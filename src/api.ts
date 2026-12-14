import { DeferredPromise } from "./DeferredPromise";

export type ReceiverFn<R> = (...data: any) => R;

type MessageBase = {
	type: "call" | "response" | "error";
	id: number;
	name: string;
}

type CallMessage = MessageBase & {
	type: "call";
	data: any;
}

type ResponseMessage = MessageBase & {
	type: "response";
	data: any;
}

type ErrorMessage = MessageBase & {
	type: "error";
	errorJSON: string;
}

type ConnectMessage = {
	type: "connect";
}

type Message = CallMessage | ResponseMessage | ErrorMessage | ConnectMessage;

const promisesByID: Record<number, DeferredPromise<any>> = {};
	// a Map, not an object, so that names like "toString" or "__proto__" aren't
	// found on a prototype when nothing is registered for them
const receiversByName = new Map<string, ReceiverFn<unknown>>();
const postQueue: Message[] = [];
const receiveQueue = new Set<CallMessage>;
let currentID = 0;
let post: (message: Message) => void;
let isConnected = false;

/**
 * Makes a call between the main and UI threads.  It returns a promise that can
 * be awaited until the other side responds.
 *
 * @param {string} name - The name of the receiver in the other thread that is
 * expected to respond this call.
 * @param {...any} data - Zero or more parameters to send to the receiver.  They
 * must be of types that can be passed through `postMessage()`.
 * @return Promise<T> - A promise that will be resolved with the receiver's
 * response when it is sent.
 */
export function call<T>(
	name: string,
	...data: any[])
{
	const id = currentID++;
	const promise = new DeferredPromise<T>();

	promisesByID[id] = promise;
	post({ type: "call", id, name, data });

	return promise;
}

/**
 * Registers a function to receive calls with a particular name.  It will receive
 * whatever parameters are passed to the `call()` function.  Its return value
 * will be sent back to the caller.
 *
 * If the receiver returns a promise, then no response will be sent to the
 * caller until the promise resolves.
 *
 * Only a single function can respond to any given name, so subsequent calls to
 * `receive()` will replace the previously registered function.
 *
 * @param {string} name - The name of the receiver.
 * @param {ReceiverFn} fn - The function that will receive calls to the `name`
 * parameter.
 */
export function receive<R>(
	name: string,
	fn: ReceiverFn<R>)
{
	receiversByName.set(name, fn);

		// now that the new receiver has been registered, call it with any messages
		// that have been queued for it.  we do this in a timeout so the code calling
		// receive() doesn't have to await the result.
		// the queue is copied when this timeout fires, not when receive() is called.
		// iterating a copy matters because handleCall() re-queues a message whose
		// receiver has gone away, and re-adding to a Set while iterating it would
		// loop forever.
	setTimeout(async () => {
		for (const message of [...receiveQueue]) {
				// stop if ignore() was called after receive() or during an earlier
				// await, leaving the remaining messages queued for the next receiver
			if (!receiversByName.has(name)) {
				break;
			}

				// another drain for this name, from a second receive() call, may have
				// handled this message while we were awaiting, so skip it if it's no
				// longer in the live queue
			if (message.name === name && receiveQueue.has(message)) {
				receiveQueue.delete(message);
				await handleCall(message);
			}
		}
	});
}

/**
 * Unregisters the receiver for a given call name.  Subsequent calls to that
 * name from the other thread will never return.
 *
 * @param {string} name - The name of the receiver to unregister.
 */
export function ignore(
	name: string)
{
	receiversByName.delete(name);
}

	// add the environment-specific ways of sending/receiving messages
if (typeof window === "undefined") {
		// we're in the main thread
	post = (message: Message) => {
		if (isConnected) {
			figma.ui.postMessage(message);
		} else {
			postQueue.push(message);
		}
	};

	figma.ui.on("message", handleMessage);
} else {
		// we're in the UI thread
	post = (message: Message) => window.parent.postMessage({ pluginMessage: message }, "*");

		// other code in the page can post messages too, and their data may be null
	addEventListener("message", ({ data }) => {
		const pluginMessage = data?.pluginMessage;

		if (pluginMessage && typeof pluginMessage === "object") {
			return handleMessage(pluginMessage);
		}
	});

		// tell the main thread we're initialized, now that the listener is set up
	post({ type: "connect" });
}

async function handleCall(
	message: CallMessage)
{
	const receiver = receiversByName.get(message?.name);

	if (receiver) {
		const { id, name, data } = message;

		try {
			const response = await receiver(...data);

			post({ type: "response", id, name, data: response });
		} catch (error) {
			post({ type: "error", id, name, errorJSON: serializeError(error) });
		}
	} else {
			// queue this message until a receiver is registered for it
		receiveQueue.add(message);
	}
}

function serializeError(
	error: unknown)
{
	if (error !== null && typeof error === "object") {
		try {
				// the Figma postMessage() seems to just stringify everything, but that
				// turns an Error into {}.  so explicitly walk its own properties and
				// stringify that.
			return JSON.stringify(error, Object.getOwnPropertyNames(error));
		} catch {
				// fall through for circular references or other stringify failures
		}
	}

		// for thrown primitives like strings or undefined, use the value as the
		// message.  if it's an object that couldn't be stringified, use its message.
	const message = (error as any)?.message ?? error;

	return JSON.stringify({ message: String(message) });
}

function handleResponse(
	message: ResponseMessage)
{
	if (message?.id in promisesByID) {
		const { id, data } = message;
		const promise = promisesByID[id];

		delete promisesByID[id];
		promise.resolve(data);
	}
}

function handleError(
	message: ErrorMessage)
{
	if (message?.id in promisesByID) {
		const { id, errorJSON } = message;
		const promise = promisesByID[id];

		delete promisesByID[id];

			// parse the stringified error, turn it back into an Error, and reject the
			// promise with it
		const { message: errorMessage, ...rest } = JSON.parse(errorJSON);
			// passing a cause to the constructor is available in Chrome 93+
			//@ts-ignore
		const error = new Error(errorMessage, { cause: rest });

		promise.reject(error);
	}
}

function handleConnect()
{
	isConnected = true;

	if (postQueue.length) {
		postQueue.forEach((message) => post(message));
		postQueue.length = 0;
	}
}

async function handleMessage(
	message: Message)
{
	if (!message || typeof message !== "object") {
		return;
	}

	switch (message.type) {
		case "call":
			await handleCall(message);
			break;

		case "response":
			handleResponse(message);
			break;

		case "error":
			handleError(message);
			break;

		case "connect":
			handleConnect();
			break;
	}
}
