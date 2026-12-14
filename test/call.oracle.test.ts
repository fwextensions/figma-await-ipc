/*
This oracle owns the life of a call: for any sequence of `call()`, `receive()`
and `ignore()` in the main and UI threads, which receiver runs each call, in
what order, and what the caller's promise does.  It is checked each time both
threads go quiet, and it owns `src/api.ts`.

```ts
receive("double", (n) => n * 2)   // in the other thread
await call("double", 21)          // → 42: the receiver's answer for exactly these arguments
await call("fail")                // → rejects with an Error carrying the message the receiver threw
call("later", 1)                  // → pending while "later" has no receiver, whatever the name
receive("later", fn)              // → fn gets every waiting call, in the order they were made
call("job", () => {})             // → throws: a function can't be sent, connected or not
```

Why does `call("job", 3)` reach the receiver before calls 1 and 2 that were
made first?  A call that arrives with no receiver waits.  A call that arrives
with one is run at once.  So when 1 and 2 are waiting and a receiver registers,
anything that hands them over later than "now", or one at a time, leaves a
window in which 3 arrives, finds a receiver, and runs ahead of them.

Three parts make the behavior.  The registration is the one receiver a name
has in a thread: `receive()` sets it, `ignore()` clears it.  The line is the
calls to a name, in the order the caller made them, that no receiver has run
yet.  The yield is the moment a thread finishes what it is doing: calls cross
between threads only then, so a call is never run inside the tick that made
it, and several registrations in one tick count as the last one.

The laws.  Own answer: for every call that a receiver runs, the call settles
with what that receiver did with exactly its arguments, resolving with the
returned value once any returned promise resolves, or rejecting with an Error
that carries the thrown message.  Waits for a receiver: for every name, and
every call made while the other thread has no registration for it, the call
stays pending and no function runs; once one is registered, the whole line is
handed to it without waiting for earlier calls to be answered.  One receiver
per name: for every call, exactly one receiver runs it, once, with its
arguments, and it is the registration its thread had at the yield.  In order:
for every name and direction, receivers run the calls in the order the caller
made them.  Startup: for every sequence of main-thread calls made before the
UI connects, nothing is posted until it connects, and then every call is
posted in the order made.  Throws: `call()` throws exactly when an argument
can't be sent, and then nothing else changes; otherwise `call()`, `receive()`
and `ignore()` return, and nothing is thrown unhandled in either thread.

The edges are names every object already has (`toString`, `__proto__`), where
a lookup finds a function nobody registered; a slow receiver holding the head
of the line; `receive()` then `ignore()`, or two `receive()`s, in one tick;
and an unsendable call among the ones held for startup.  A caller sees a
broken law as a promise that never settles, an answer from a function they
never registered, or state applied in the wrong order.

The model keeps a Map of registrations per thread and the list of calls, and
at each yield hands every call whose name has a registration to it, in call
order.  The histories are ticks of one to three actions, then a yield in
which the driver either delivers messages before timers or timers before
messages.  Receivers return, throw, or hold their call open until a `release`
action; what they throw is an Error, a string, a number, null, undefined, a
plain object or an Error that can't be stringified.  The driver loads `src/api.ts` twice, as the two threads, joined by a
fake `postMessage` that structured-clones and keeps messages in order; it
records every receiver run, every call's promise, every call message the main
thread posts, and every error, including a thread that fails to load.  It
does not observe time: a yield runs until both threads are quiet.

Limits.  The UI connects once: a second UI load is not generated.  Messages
that are not from this library, and a response for an unknown id, are not
generated.  What survives of a thrown error beyond its message (its name,
its own properties, a cause) is not compared.  Arguments and answers are
numbers and plain objects only.
*/

import fc from "fast-check";
import { vi } from "vitest";
import { differs, oracleProperty, pass, useOracleClock, withinTurns } from "@tanstack/oracles";
import type { Observation, Verdict } from "@tanstack/oracles";

type Api = typeof import("../src/api");
type Side = "main" | "ui";
type Behavior = "return" | "throw" | "hold";
	// what a receiver throws, or rejects with, when it refuses a call
type Thrown = "error" | "text" | "number" | "nothing" | "null" | "object" | "circular";

	// ---- histories --------------------------------------------------------

	// the UI thread does not exist before it connects, so the early ticks can only
	// act in the main thread
type EarlyAction =
	| { kind: "call"; name: string; extra: number[]; sendable: boolean }
	| { kind: "receive"; name: string; behavior: Behavior; thrown: Thrown }
	| { kind: "ignore"; name: string };

type Action =
	| { kind: "call"; from: Side; name: string; extra: number[]; sendable: boolean }
	| { kind: "receive"; on: Side; name: string; behavior: Behavior; thrown: Thrown }
	| { kind: "ignore"; on: Side; name: string }
		// lets the receiver that holds call number `call` answer it, if one does
	| { kind: "release"; call: number; fail: boolean };

type History = {
	early: EarlyAction[][];
	ticks: { actions: Action[]; arriveFirst: boolean }[];
};

	// two ordinary names, so calls collide on a name often, and names that a plain
	// object lookup finds without anyone registering them
const BUILTIN_NAMES = ["toString", "constructor", "__proto__", "valueOf", "hasOwnProperty", "bind"];
const name = fc.oneof(
	{ weight: 5, arbitrary: fc.constantFrom("a", "b") },
	{ weight: 2, arbitrary: fc.constantFrom(...BUILTIN_NAMES) },
);
const side = fc.constantFrom<Side>("main", "ui");
const behavior = fc.constantFrom<Behavior>("return", "throw", "hold");
const thrown = fc.constantFrom<Thrown>("error", "error", "text", "number", "nothing", "null", "object", "circular");
const extra = fc.array(fc.integer({ min: 0, max: 3 }), { maxLength: 2 });
	// most calls can be sent
const sendable = fc.constantFrom(true, true, true, false);

const earlyAction: fc.Arbitrary<EarlyAction> = fc.oneof(
	{ weight: 3, arbitrary: fc.record({ kind: fc.constant("call" as const), name, extra, sendable }) },
	{ weight: 1, arbitrary: fc.record({ kind: fc.constant("receive" as const), name, behavior, thrown }) },
	{ weight: 1, arbitrary: fc.record({ kind: fc.constant("ignore" as const), name }) },
);
const action: fc.Arbitrary<Action> = fc.oneof(
	{ weight: 5, arbitrary: fc.record({ kind: fc.constant("call" as const), from: side, name, extra, sendable }) },
	{ weight: 4, arbitrary: fc.record({ kind: fc.constant("receive" as const), on: side, name, behavior, thrown }) },
	{ weight: 2, arbitrary: fc.record({ kind: fc.constant("ignore" as const), on: side, name }) },
	{ weight: 2, arbitrary: fc.record({ kind: fc.constant("release" as const), call: fc.nat({ max: 9 }), fail: fc.boolean() }) },
);
const history: fc.Arbitrary<History> = fc.record({
	early: fc.array(fc.array(earlyAction, { minLength: 1, maxLength: 3 }), { maxLength: 2 }),
	ticks: fc.array(
		fc.record({ actions: fc.array(action, { minLength: 1, maxLength: 3 }), arriveFirst: fc.boolean() }),
		{ maxLength: 8 },
	),
});

	// ---- plan -------------------------------------------------------------

type PlanAction =
	| { kind: "call"; id: number; from: Side; name: string; args: number[]; sendable: boolean }
	| { kind: "receive"; tag: string; on: Side; name: string; behavior: Behavior; thrown: Thrown }
	| { kind: "ignore"; on: Side; name: string }
	| { kind: "release"; id: number; fail: boolean }
	| { kind: "connect" };

type Step = { actions: PlanAction[]; arriveFirst: boolean };
type Plan = { steps: Step[] };

/**
 * Numbers the calls in the order they are made, so a call's number is also its
 * first argument, and tags each receiver.  The UI connects after the early
 * ticks, and a last step lets every receiver that still holds a call answer it.
 */
function resolve(
	{ early, ticks }: History): Plan
{
	let calls = 0;
	let receivers = 0;
	const number = (a: { name: string; extra: readonly number[]; sendable: boolean }, from: Side): PlanAction =>
		({ kind: "call", id: calls, from, name: a.name, args: [calls++, ...a.extra], sendable: a.sendable });
	const steps: Step[] = [];

	for (const actions of early) {
		steps.push({
			arriveFirst: true,
			actions: actions.map((a): PlanAction =>
				a.kind === "call" ? number(a, "main")
					: a.kind === "receive" ? { kind: "receive", tag: `r${receivers++}`, on: "main", name: a.name, behavior: a.behavior, thrown: a.thrown }
					: { kind: "ignore", on: "main", name: a.name }),
		});
	}

	steps.push({ arriveFirst: true, actions: [{ kind: "connect" }] });

	for (const { actions, arriveFirst } of ticks) {
		steps.push({
			arriveFirst,
			actions: actions.flatMap((a): PlanAction[] =>
				a.kind === "call" ? [number(a, a.from)]
					: a.kind === "receive" ? [{ kind: "receive", tag: `r${receivers++}`, on: a.on, name: a.name, behavior: a.behavior, thrown: a.thrown }]
					: a.kind === "ignore" ? [{ kind: "ignore", on: a.on, name: a.name }]
						// a release names one of the calls made so far, and does nothing
						// before the first call
					: calls > 0 ? [{ kind: "release", id: a.call % calls, fail: a.fail }] : []),
		});
	}

	steps.push({
		arriveFirst: true,
		actions: Array.from({ length: calls }, (_, id): PlanAction => ({ kind: "release", id, fail: false })),
	});

	return { steps };
}

	// what the driver's receivers do with a call, which the model predicts too
const answer = (tag: string, args: readonly unknown[]) => ({ by: tag, args: [...args] });
const refusal = (tag: string, args: readonly unknown[]) => `${tag} refused ${args.join(",")}`;

/**
 * The value a receiver throws to refuse a call.  Only the driver calls this.
 */
function refuse(
	thrown: Thrown,
	tag: string,
	args: readonly unknown[]): unknown
{
	const text = refusal(tag, args);

	switch (thrown) {
		case "error": return new Error(text);
		case "text": return text;
		case "number": return args.length;
		case "nothing": return undefined;
		case "null": return null;
		case "object": return { message: text, code: 7 };
		case "circular": {
			const error: Error & { self?: unknown } = new Error(text);

			error.self = error;

			return error;
		}
	}
}

/**
 * The message the caller's rejection carries: the thrown error's or object's
 * message, or the thrown value itself as text when it isn't an object.
 */
const rejection = (thrown: Thrown, tag: string, args: readonly unknown[]): Outcome => ({
	error: true,
	rejected: thrown === "number" ? String(args.length)
		: thrown === "nothing" ? "undefined"
		: thrown === "null" ? "null"
		: refusal(tag, args),
});

	// ---- model ------------------------------------------------------------

type Outcome = "threw" | "pending" | { resolved: unknown } | { rejected: string; error: boolean };
type Run = { on: Side; name: string; receiver: string; args: unknown[] };
type Snapshot = {
		// one per call made so far, by call number
	outcomes: Outcome[];
		// every receiver run so far
	ran: Run[];
		// the numbers of the calls the main thread has posted to the UI so far
	posted: number[];
		// everything thrown where nothing should be
	errors: string[];
};
type Expected = { ticks: Snapshot[] };

const other = (side: Side): Side => side === "main" ? "ui" : "main";

/**
 * The expected snapshot after each step, from the plan alone.
 */
function model(
	plan: Plan): Expected
{
		// the registration: the one receiver a name has in a thread
	const registrations: Record<Side, Map<string, { tag: string; behavior: Behavior; thrown: Thrown }>> = { main: new Map(), ui: new Map() };
	const calls: { id: number; from: Side; name: string; args: number[]; by?: { tag: string; thrown: Thrown }; held: boolean; outcome: Outcome }[] = [];
	const ran: Run[] = [];
	const ticks: Snapshot[] = [];
	let connected = false;

	for (const step of plan.steps) {
		for (const action of step.actions) {
			switch (action.kind) {
				case "call":
						// throws: call() throws exactly when an argument can't be sent
					calls.push({ ...action, held: false, outcome: action.sendable ? "pending" : "threw" });
					break;

				case "receive":
						// one receiver per name: a second receive() replaces the first
					registrations[action.on].set(action.name, action);
					break;

				case "ignore":
					registrations[action.on].delete(action.name);
					break;

				case "release": {
						// own answer: a returned promise settles the call when it settles
					const call = calls[action.id];

					if (call.held && call.by) {
						call.held = false;
						call.outcome = action.fail
							? rejection(call.by.thrown, call.by.tag, call.args)
							: { resolved: answer(call.by.tag, call.args) };
					}
					break;
				}

				case "connect":
					connected = true;
					break;
			}
		}

			// the yield.  waits for a receiver: the line is every call that no
			// receiver has run, and a name's registration gets its whole line.
			// in order: the line is in call order.  a call from the main thread
			// can't cross before the UI connects.
		for (const call of calls) {
			const registration = registrations[other(call.from)].get(call.name);

			if (call.outcome === "threw" || call.by || !registration || !(connected || call.from === "ui")) {
				continue;
			}

			const { tag, behavior, thrown } = registration;

			call.by = { tag, thrown };
			call.held = behavior === "hold";
			ran.push({ on: other(call.from), name: call.name, receiver: tag, args: call.args });

				// own answer: the receiver's return value, or the message it threw
			if (behavior === "return") {
				call.outcome = { resolved: answer(tag, call.args) };
			} else if (behavior === "throw") {
				call.outcome = rejection(thrown, tag, call.args);
			}
		}

		ticks.push({
			outcomes: calls.map((call) => call.outcome),
			ran: [...ran],
				// startup: nothing is posted until the UI connects, then every call
				// that can be sent, in the order made
			posted: connected ? calls.filter((call) => call.from === "main" && call.outcome !== "threw").map((call) => call.id) : [],
			errors: [],
		});
	}

	return { ticks };
}

	// ---- reach ------------------------------------------------------------

const STATES = [
	"answered", "refused", "held then released",
	"line handed over", "line handed to a holding receiver", "arrival behind the line",
	"arrival behind a held call", "builtin name waits", "builtin name ignored",
	"replaced", "ignored with a call waiting", "registered and ignored in one tick",
	"replaced in one tick", "early call", "early unsendable call", "unsendable call",
] as const;

/**
 * The states a history enters, from its plan and the model's snapshots.
 */
function reached(
	plan: Plan,
	_trace: ReadonlyArray<Observation>,
	{ ticks }: Expected): string[]
{
	const states = new Set<string>();
	const registered: Record<Side, Set<string>> = { main: new Set(), ui: new Set() };
	const madeAt: number[] = [];
	const meta: { from: Side; name: string; sendable: boolean }[] = [];
	let connected = false;

	plan.steps.forEach((step, index) => {
		const before = index > 0 ? ticks[index - 1] : { outcomes: [], ran: [], posted: [], errors: [] };
		const after = ticks[index];
		const ranBefore = new Set(before.ran.map((run) => run.args[0]));
		const waiting = (on: Side, name: string) => meta.some((call, id) =>
			other(call.from) === on && call.name === name && call.sendable && !ranBefore.has(id));
		const touched = new Map<string, string[]>();

		for (const action of step.actions) {
			if (action.kind === "connect") {
				connected = true;
			} else if (action.kind === "call") {
				madeAt[action.id] = index;
				meta[action.id] = action;

				if (!action.sendable) {
					states.add(connected ? "unsendable call" : "early unsendable call");
				} else if (!connected) {
					states.add("early call");
				}
			} else if (action.kind === "receive" || action.kind === "ignore") {
				const key = `${action.on} ${action.name}`;
				const kinds = touched.get(key) ?? [];

				if (registered[action.on].has(action.name)) {
					states.add(action.kind === "receive" ? "replaced" : BUILTIN_NAMES.includes(action.name) ? "builtin name ignored" : "replaced");
				}

				if (waiting(action.on, action.name) && kinds.includes("receive")) {
					states.add(action.kind === "ignore" ? "registered and ignored in one tick" : "replaced in one tick");
				}

				touched.set(key, [...kinds, action.kind]);
				registered[action.on][action.kind === "receive" ? "add" : "delete"](action.name);
			}
		}

		const delivered = after.ran.slice(before.ran.length);
		const heldBefore = new Set(before.ran.filter((run) => before.outcomes[run.args[0] as number] === "pending").map((run) => `${run.on} ${run.name}`));

		for (const run of delivered) {
			const key = `${run.on} ${run.name}`;
			const id = run.args[0] as number;
			const sameLine = delivered.filter((peer) => `${peer.on} ${peer.name}` === key);
			const waited = sameLine.filter((peer) => madeAt[peer.args[0] as number] < index);

			if (madeAt[id] < index) {
				states.add("line handed over");

				if (waited.length > 1 && after.outcomes[id] === "pending") {
					states.add("line handed to a holding receiver");
				}
			} else {
				if (waited.length > 0) {
					states.add("arrival behind the line");
				}

				if (heldBefore.has(key)) {
					states.add("arrival behind a held call");
				}
			}
		}

		after.outcomes.forEach((outcome, id) => {
			const was = before.outcomes[id];

			if (typeof outcome === "object") {
				states.add("resolved" in outcome ? "answered" : "refused");

				if (was === "pending" && ranBefore.has(id)) {
					states.add("held then released");
				}
			} else if (outcome === "pending" && !after.ran.some((run) => run.args[0] === id)) {
				const call = meta[id];
				const canCross = connected || call.from === "ui";

				if (canCross && BUILTIN_NAMES.includes(call.name)) {
					states.add("builtin name waits");
				}

				if (canCross && step.actions.some((action) => action.kind === "ignore" && action.on === other(call.from) && action.name === call.name)) {
					states.add("ignored with a call waiting");
				}
			}
		});
	});

	return [...states];
}

	// ---- driver -----------------------------------------------------------

	// one event-loop turn, which lets every pending promise callback run
const turn = () => withinTurns(new Promise(() => {}), 1);

/**
 * Plain data for the trace.  A value from production that isn't plain data is
 * recorded by its brand, so the check can still reject it.
 */
function toData(
	value: unknown): unknown
{
	if (Array.isArray(value)) {
		return value.map(toData);
	}

	if (value !== null && typeof value === "object") {
		const prototype = Object.getPrototypeOf(value);

		return prototype === Object.prototype || prototype === null
			? Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, toData(entry)]))
			: Object.prototype.toString.call(value);
	}

	return typeof value === "function" || typeof value === "symbol" || typeof value === "bigint" ? String(value) : value;
}

/**
 * Runs a plan against two copies of the real module, loaded the way
 * test/harness.ts loads them, and records a snapshot at each yield.
 */
async function driver(
	plan: Plan,
	observe: (checkpoint: string, value: unknown) => void)
{
	const errors: string[] = [];
	const failed = (where: string) => (error: unknown) => {
		errors.push(`${where}: ${(error as Error)?.message ?? String(error)}`);
	};
	const outcomes: Outcome[] = [];
	const ran: Run[] = [];
	const posted: number[] = [];
	const held: { id: unknown; settle: (fail: boolean) => void }[] = [];
		// messages posted and not yet delivered, oldest first
	const transit: Record<Side, unknown[]> = { main: [], ui: [] };
	const listeners: Partial<Record<Side, (message: any) => unknown>> = {};
	let connected = false;

	vi.resetModules();
	vi.stubGlobal("figma", {
		ui: {
			on(type: string, fn: (message: any) => unknown) {
				if (type === "message") {
					listeners.main = fn;
				}
			},
			postMessage(message: any) {
					// like the real postMessage(), this throws on what can't be cloned
				const copy = structuredClone(message);

				if (copy?.type === "call") {
					posted.push(copy.data?.[0]);
				}

					// before the UI has loaded, nothing is listening
				if (connected) {
					transit.ui.push(copy);
				}
			},
		},
	});

	const main: Api | void = await import("../src/api").catch(failed("main thread load"));

		// the UI copy loads now, and its "connect" message stays in transit until
		// the plan's connect step
	vi.resetModules();
	vi.stubGlobal("addEventListener", (type: string, fn: (event: { data: any }) => unknown) => {
		if (type === "message") {
			listeners.ui = (pluginMessage) => fn({ data: { pluginMessage } });
		}
	});
	vi.stubGlobal("window", {
		parent: {
			postMessage(data: any) {
				transit.main.push(structuredClone(data).pluginMessage);
			},
		},
	});

	const ui: Api | void = await import("../src/api").catch(failed("UI thread load"));

		// a thread that fails to load is recorded, and ends the history
	if (!main || !ui) {
		vi.unstubAllGlobals();
		observe("tick", { outcomes: [], ran: [], posted: [], errors: [...errors] });

		return;
	}

	const api = { main, ui };
	const clock = useOracleClock();
	const clockTimeout = globalThis.setTimeout;

		// production starts async work in timers, so a rejection there would be
		// lost.  record it instead.
	globalThis.setTimeout = ((callback: (...args: unknown[]) => unknown, ms?: number, ...args: unknown[]) =>
		clockTimeout(() => {
			try {
				Promise.resolve(callback(...args)).catch(failed("timer"));
			} catch (error) {
				failed("timer")(error);
			}
		}, ms)) as typeof setTimeout;

	const receiver = (tag: string, behavior: Behavior, thrown: Thrown, on: Side, name: string) => (...args: unknown[]) => {
		ran.push({ on, name, receiver: tag, args: toData(args) as unknown[] });

		if (behavior === "return") {
			return answer(tag, args);
		}

		if (behavior === "throw") {
			throw refuse(thrown, tag, args);
		}

		return new Promise((resolve, reject) => held.push({
			id: args[0],
			settle: (fail) => fail ? reject(refuse(thrown, tag, args)) : resolve(answer(tag, args)),
		}));
	};

	function act(
		action: PlanAction)
	{
		switch (action.kind) {
			case "call":
				try {
					const args: unknown[] = action.sendable ? action.args : [...action.args, () => {}];

					outcomes[action.id] = "pending";
					api[action.from].call(action.name, ...args).then(
						(value) => outcomes[action.id] = { resolved: toData(value) },
						(error) => outcomes[action.id] = {
							rejected: String(error?.message),
							error: Object.prototype.toString.call(error) === "[object Error]",
						});
				} catch {
					outcomes[action.id] = "threw";
				}
				break;

			case "receive":
				try {
					api[action.on].receive(action.name, receiver(action.tag, action.behavior, action.thrown, action.on, action.name));
				} catch (error) {
					failed("receive()")(error);
				}
				break;

			case "ignore":
				try {
					api[action.on].ignore(action.name);
				} catch (error) {
					failed("ignore()")(error);
				}
				break;

			case "release":
				for (let index = held.length - 1; index >= 0; index--) {
					if (held[index].id === action.id) {
						held.splice(index, 1)[0].settle(action.fail);
					}
				}
				break;

			case "connect":
				connected = true;
				break;
		}
	}

	async function deliver()
	{
		let delivered = false;

		for (const to of ["ui", "main"] as const) {
				// the UI's messages stay in transit until it has connected
			while (connected && transit[to].length) {
				const message = transit[to].shift();

				delivered = true;

				try {
						// a thread with no listener loses the message
					Promise.resolve(listeners[to]?.(message)).catch(failed(`${to} message`));
				} catch (error) {
					failed(`${to} message`)(error);
				}

				await turn();
			}
		}

		return delivered;
	}

	async function fire()
	{
		if (!vi.getTimerCount()) {
			return false;
		}

		vi.runOnlyPendingTimers();
		await turn();

		return true;
	}

		// the yield: both threads run until neither has a message or a timer left
	async function settle(
		arriveFirst: boolean)
	{
		const order = arriveFirst ? [deliver, fire] : [fire, deliver];
		let busy = true;

		await turn();

		for (let rounds = 0; busy; rounds++) {
			if (rounds > 200) {
				throw new Error("the threads never went quiet");
			}

			busy = await order[0]();
			busy = await order[1]() || busy;
		}
	}

	try {
		for (const step of plan.steps) {
			step.actions.forEach(act);
			await settle(step.arriveFirst);
			observe("tick", {
				outcomes: Array.from(outcomes, (outcome) => outcome),
				ran: ran.map((run) => ({ ...run })),
				posted: [...posted],
				errors: [...errors],
			});
		}
	} finally {
		clock.release();
		vi.unstubAllGlobals();
	}
}

	// ---- checks -----------------------------------------------------------

const idOf = (run: Run) => run.args[0];
const runsOf = (snapshot: Snapshot, id: number) => snapshot.ran.filter((run) => idOf(run) === id);

/**
 * Compares each recorded snapshot with the model's, in order, and reports the
 * first difference.
 */
function eachTick(
	observations: ReadonlyArray<Observation>,
	expected: Expected,
	compare: (seen: Snapshot, owed: Snapshot, index: number, earlier: { seen: Snapshot[]; owed: Snapshot[] }) => Verdict | undefined): Verdict
{
	const seen = observations.filter(({ checkpoint }) => checkpoint === "tick").map(({ value }) => value as Snapshot);

	for (let index = 0; index < seen.length; index++) {
		const verdict = compare(seen[index], expected.ticks[index], index,
			{ seen: seen.slice(0, index + 1), owed: expected.ticks.slice(0, index + 1) });

		if (verdict) {
			return verdict;
		}
	}

	return pass;
}

	// own answer is owed for a call once a receiver has run it.  whether, when
	// and by whom it was run are the other laws' business, so this compares the
	// calls that were run by the model's receiver at the model's tick.
const answerCheck = (_plan: Plan, observations: ReadonlyArray<Observation>, expected: Expected) =>
	eachTick(observations, expected, (seen, owed, index, earlier) => {
		const agreed = owed.outcomes.map((_, id) => owed.ran.some((run) => idOf(run) === id)
			&& earlier.owed.every((tick, at) => differs("", "", runsOf(earlier.seen[at], id), runsOf(tick, id)) === undefined));

		return differs(`tick ${index}`, "own answer",
			seen.outcomes.map((outcome, id) => agreed[id] ? outcome : null),
			owed.outcomes.map((outcome, id) => agreed[id] ? outcome : null),
			"a call that a receiver ran did not settle with that receiver's answer");
	});

const waitsCheck = (_plan: Plan, observations: ReadonlyArray<Observation>, expected: Expected) =>
	eachTick(observations, expected, (seen, owed, index) => {
		const sent = owed.outcomes.map((outcome) => outcome !== "threw");
		const inLine = owed.outcomes.map((_, id) => sent[id] && runsOf(owed, id).length === 0);

		return differs(`tick ${index}`, "waits for a receiver",
				seen.outcomes.map((outcome, id) => inLine[id] ? { ran: runsOf(seen, id).length > 0, outcome } : null),
				owed.outcomes.map((outcome, id) => inLine[id] ? { ran: false, outcome } : null),
				"a call whose name has no receiver did not wait")
			?? differs(`tick ${index}`, "waits for a receiver",
				seen.outcomes.map((_, id) => sent[id] && !inLine[id] ? runsOf(seen, id).length > 0 : null),
				owed.outcomes.map((_, id) => sent[id] && !inLine[id] ? true : null),
				"a call whose name has a receiver was not handed to it");
	});

const receiverCheck = (_plan: Plan, observations: ReadonlyArray<Observation>, expected: Expected) =>
	eachTick(observations, expected, (seen, owed, index) => {
		const both = owed.outcomes.map((_, id) => runsOf(owed, id).length > 0 && runsOf(seen, id).length > 0);

		return differs(`tick ${index}`, "one receiver per name",
			owed.outcomes.map((_, id) => both[id] ? runsOf(seen, id) : null),
			owed.outcomes.map((_, id) => both[id] ? runsOf(owed, id) : null),
			"a call was not run exactly once, by the registered receiver, with its arguments");
	});

	// the order of the calls that both the model and production ran, per thread
	// and name.  a call that is missing or extra is not an order.
function order(
	snapshot: Snapshot,
	peer: Snapshot)
{
	const lines = new Map<string, unknown[]>();

	for (const run of snapshot.ran) {
		if (peer.ran.some((other) => idOf(other) === idOf(run) && other.on === run.on && other.name === run.name)) {
			const key = `${run.on} ${run.name}`;

			lines.set(key, [...lines.get(key) ?? [], idOf(run)]);
		}
	}

	return lines;
}

const orderCheck = (_plan: Plan, observations: ReadonlyArray<Observation>, expected: Expected) =>
	eachTick(observations, expected, (seen, owed, index) =>
		differs(`tick ${index}`, "in order", order(seen, owed), order(owed, seen),
			"a receiver ran calls in a different order than the caller made them"));

const startupCheck = (_plan: Plan, observations: ReadonlyArray<Observation>, expected: Expected) =>
	eachTick(observations, expected, (seen, owed, index) =>
		differs(`tick ${index}`, "startup", seen.posted, owed.posted,
			"the calls the main thread has posted are not the calls it has made, in order, once the UI is connected"));

const threw = (snapshot: Snapshot) => snapshot.outcomes.flatMap((outcome, id) => outcome === "threw" ? [id] : []);

const throwsCheck = (_plan: Plan, observations: ReadonlyArray<Observation>, expected: Expected) =>
	eachTick(observations, expected, (seen, owed, index) =>
		differs(`tick ${index}`, "throws", { threw: threw(seen), errors: seen.errors }, { threw: threw(owed), errors: owed.errors },
			"call() did not throw exactly for the unsendable calls, or something else threw"));

	// ---- constructed histories --------------------------------------------

const call = (from: Side, name: string, sendable = true, extra: number[] = []): Action => ({ kind: "call", from, name, extra, sendable });
const receive = (on: Side, name: string, behavior: Behavior = "return", thrown: Thrown = "error"): Action => ({ kind: "receive", on, name, behavior, thrown });
const ignore = (on: Side, name: string): Action => ({ kind: "ignore", on, name });
const release = (id: number, fail = false): Action => ({ kind: "release", call: id, fail });
const tick = (...actions: Action[]) => ({ actions, arriveFirst: true });
const timersFirst = (...actions: Action[]) => ({ actions, arriveFirst: false });
const early = (name: string, sendable = true): EarlyAction => ({ kind: "call", name, extra: [], sendable });

const constructed: { name: string; enters: string[]; build: () => History }[] = [
	{
		name: "answers in both directions",
		enters: ["answered", "refused", "held then released"],
		build: () => ({
			early: [],
			ticks: [
				tick(receive("ui", "a"), receive("main", "a", "throw"), receive("ui", "b", "hold")),
				tick(call("main", "a", true, [3, 1]), call("ui", "a")),
				tick(call("main", "b"), call("main", "b", true, [2])),
				tick(release(3)),
				tick(release(2, true)),
			],
		}),
	},
	{
		name: "receivers refuse with values that are not Errors",
		enters: ["refused", "held then released"],
		build: () => ({
			early: [],
			ticks: [
				tick(receive("ui", "a", "throw", "text"), receive("ui", "b", "throw", "nothing"), receive("main", "a", "throw", "object")),
				tick(call("main", "a"), call("main", "b"), call("ui", "a")),
				tick(receive("ui", "a", "throw", "null"), receive("ui", "b", "hold", "circular"), receive("main", "a", "hold", "number")),
				tick(call("main", "a"), call("main", "b"), call("ui", "a", true, [1])),
				tick(release(4, true), release(5, true)),
			],
		}),
	},
	{
		name: "a line is handed over",
		enters: ["line handed over"],
		build: () => ({
			early: [],
			ticks: [tick(call("main", "a"), call("main", "a"), call("ui", "b")), tick(call("main", "a")), timersFirst(receive("ui", "a")), tick(receive("main", "b", "throw"))],
		}),
	},
	{
		name: "a line is handed to a holding receiver",
		enters: ["line handed to a holding receiver", "held then released"],
		build: () => ({
			early: [],
			ticks: [tick(call("main", "a"), call("main", "a"), call("main", "a")), tick(receive("ui", "a", "hold")), tick(release(1)), tick(release(0, true))],
		}),
	},
	{
		name: "a call arrives behind the line",
		enters: ["arrival behind the line"],
		build: () => ({
			early: [],
			ticks: [tick(call("main", "a")), tick(receive("ui", "a"), call("main", "a")), tick(call("ui", "b")), timersFirst(receive("main", "b"), call("ui", "b"))],
		}),
	},
	{
		name: "a call arrives behind a held call",
		enters: ["arrival behind a held call", "line handed to a holding receiver"],
		build: () => ({
			early: [],
			ticks: [tick(call("main", "a"), call("main", "a")), tick(receive("ui", "a", "hold")), tick(call("main", "a")), tick(release(0))],
		}),
	},
	{
		name: "builtin names wait",
		enters: ["builtin name waits", "line handed over"],
		build: () => ({
			early: [],
			ticks: [
				tick(...BUILTIN_NAMES.slice(0, 3).map((name) => call("main", name))),
				tick(...BUILTIN_NAMES.slice(3).map((name) => call("main", name))),
				tick(...BUILTIN_NAMES.slice(0, 3).map((name) => call("ui", name))),
				tick(...BUILTIN_NAMES.slice(3).map((name) => call("ui", name))),
				tick(receive("ui", "toString"), receive("main", "valueOf", "hold"), receive("ui", "__proto__", "throw")),
			],
		}),
	},
	{
		name: "a builtin name is ignored",
		enters: ["builtin name ignored", "builtin name waits"],
		build: () => ({
			early: [],
			ticks: [
				tick(receive("ui", "__proto__"), receive("main", "toString")),
				tick(call("main", "__proto__"), call("ui", "toString")),
				tick(ignore("ui", "__proto__"), ignore("main", "toString")),
				tick(call("main", "__proto__"), call("ui", "toString"), call("main", "bind")),
				tick(receive("ui", "__proto__", "throw")),
			],
		}),
	},
	{
		name: "a receiver is replaced, then ignored",
		enters: ["replaced", "ignored with a call waiting", "line handed over"],
		build: () => ({
			early: [],
			ticks: [
				tick(receive("ui", "a"), call("main", "a")),
				tick(receive("ui", "a", "throw")),
				tick(call("main", "a")),
				tick(call("main", "a"), ignore("ui", "a")),
				tick(call("main", "a")),
				tick(receive("ui", "a")),
			],
		}),
	},
	{
		name: "registrations change within a tick",
		enters: ["registered and ignored in one tick", "replaced in one tick"],
		build: () => ({
			early: [],
			ticks: [
				tick(call("main", "a"), call("main", "a")),
				tick(receive("ui", "a"), ignore("ui", "a")),
				timersFirst(receive("ui", "a", "throw"), receive("ui", "a", "hold")),
				tick(receive("ui", "a"), release(1)),
			],
		}),
	},
	{
		name: "a receiver is ignored while it holds the line",
		enters: ["line handed to a holding receiver", "ignored with a call waiting"],
		build: () => ({
			early: [],
			ticks: [
				tick(call("main", "a"), call("main", "a"), call("main", "a")),
				tick(receive("ui", "a", "hold")),
				tick(ignore("ui", "a"), call("main", "a")),
				tick(release(0)),
				tick(receive("ui", "a")),
			],
		}),
	},
	{
		name: "calls before the UI connects",
		enters: ["early call", "line handed over"],
		build: () => ({
			early: [[early("a"), early("b"), { kind: "receive", name: "a", behavior: "return", thrown: "error" }], [early("a"), { kind: "ignore", name: "a" }]],
			ticks: [tick(receive("ui", "a"), call("ui", "a")), tick(receive("ui", "b", "hold"), receive("main", "a", "throw"))],
		}),
	},
	{
		name: "an unsendable call before the UI connects",
		enters: ["early unsendable call", "early call"],
		build: () => ({
			early: [[early("a"), early("a", false), early("b")], [early("a")]],
			ticks: [tick(receive("ui", "a"), receive("ui", "b"))],
		}),
	},
	{
		name: "an unsendable call once connected",
		enters: ["unsendable call"],
		build: () => ({
			early: [],
			ticks: [tick(receive("ui", "a"), receive("main", "a")), tick(call("main", "a", false), call("ui", "a", false)), tick(call("main", "a"), call("ui", "a"))],
		}),
	},
];

const histories = {
	arbitrary: history,
	states: [...STATES],
	runs: 60,
	fixedSeeds: [20261214],
	bases: 1,
	constructed,
};

	// a calibration corrupts the last snapshot of a clean history
const corruptLast = (change: (last: Snapshot) => Snapshot) => (trace: ReadonlyArray<Observation>) =>
	trace.map((observation, index) => index === trace.length - 1 ? { ...observation, value: change(observation.value as Snapshot) } : observation);

	// ---- the laws ---------------------------------------------------------

oracleProperty({
	id: "call: own answer",
	owns: ["src/api.ts"],
	law: {
		statement: "For every call that a receiver runs, the call settles with what that receiver did with exactly its arguments: it resolves with the returned value once any returned promise resolves, or rejects with an Error that carries the thrown message.",
		authority: "README.md, API, call(): \"resolved with the return value of the receiver function\" and \"that exception will be rethrown from call()\"; receive(): \"If it returns a promise, then no response will be sent to the caller until the promise resolves.\"",
		limits: "Compares the rejection's message and that it is an Error, not its name, cause or other properties. Arguments and answers are numbers and plain objects.",
	},
	histories,
	resolve,
	model,
	reached,
	driver,
	check: answerCheck,
	calibrations: [{
		name: "a call resolves with another call's answer",
		law: "own answer",
		history: { constructed: "answers in both directions" },
		corrupt: corruptLast((last) => ({ ...last, outcomes: last.outcomes.map((outcome, id) => id === 0 ? last.outcomes[3] : outcome) })),
	}],
});

oracleProperty({
	id: "call: waits for a receiver",
	owns: ["src/api.ts"],
	law: {
		statement: "For every name, and every call made while the other thread has no receiver registered for it, the call stays pending and no function runs; once a receiver is registered, every waiting call is handed to it without waiting for earlier calls to be answered.",
		authority: "README.md, Usage: \"if your code awaits a call to a name that has no receiver registered in the other thread, then it will be queued\"; API, receive() and ignore(). Decision by John Dunning (GitHub fwextensions), 2026-12-14: queued calls go to a new receiver all at once, in order.",
		limits: "Names are two ordinary ones and six that Object.prototype or Function.prototype define. The UI connects once.",
	},
	histories,
	resolve,
	model,
	reached,
	driver,
	check: waitsCheck,
	calibrations: [{
		name: "a waiting call is answered by nobody's receiver",
		law: "waits for a receiver",
		history: { constructed: "a receiver is replaced, then ignored" },
		corrupt: (trace) => trace.map((observation, index) => index === 4
			? { ...observation, value: { ...observation.value as Snapshot, outcomes: (observation.value as Snapshot).outcomes.map((outcome, id) => id === 2 ? { resolved: "[object Undefined]" } : outcome) } }
			: observation),
	}, {
		name: "a waiting call is not handed over",
		law: "waits for a receiver",
		history: { constructed: "a line is handed over" },
		corrupt: corruptLast((last) => ({ ...last, ran: last.ran.filter((run) => idOf(run) !== 1) })),
	}],
});

oracleProperty({
	id: "call: one receiver per name",
	owns: ["src/api.ts"],
	law: {
		statement: "For every call, exactly one receiver runs it, once, with its arguments: the one registered for its name when its thread next yields. A second receive() replaces the first, and ignore() removes it.",
		authority: "README.md, API, receive(): \"Only a single function can respond to any given name, so subsequent calls to receive() will replace the previously registered function.\" test/api.test.ts, \"keeps calls queued when ignore() follows receive() before delivery\" and \"delivers each queued call once when receive() is called twice\".",
		limits: "Every receiver in a history is a different function, so registering the same function twice is not generated.",
	},
	histories,
	resolve,
	model,
	reached,
	driver,
	check: receiverCheck,
	calibrations: [{
		name: "a call is run twice",
		law: "one receiver per name",
		history: { constructed: "a line is handed over" },
		corrupt: corruptLast((last) => ({ ...last, ran: [...last.ran, last.ran[0]] })),
	}, {
		name: "a replaced receiver runs a call",
		law: "one receiver per name",
		history: { constructed: "a receiver is replaced, then ignored" },
		corrupt: corruptLast((last) => ({ ...last, ran: last.ran.map((run) => idOf(run) === 1 ? { ...run, receiver: "r0" } : run) })),
	}],
});

oracleProperty({
	id: "call: in order",
	owns: ["src/api.ts"],
	law: {
		statement: "For every name and direction, receivers run the calls in the order the caller made them.",
		authority: "README.md, API, receive(): \"Calls to a name that has no receiver will be queued until one is registered, at which point they will be delivered to that new receiverFn in order.\" Decision by John Dunning (GitHub fwextensions), 2026-12-14: a later call must not overtake queued calls.",
		limits: "Order between different names, and between the two directions, is not promised and not compared.",
	},
	histories,
	resolve,
	model,
	reached,
	driver,
	check: orderCheck,
	calibrations: [{
		name: "a later call runs first",
		law: "in order",
		history: { constructed: "a line is handed over" },
		corrupt: corruptLast((last) => ({ ...last, ran: [...last.ran].reverse() })),
	}],
});

oracleProperty({
	id: "call: startup",
	owns: ["src/api.ts"],
	law: {
		statement: "For every sequence of main-thread calls made before the UI connects, nothing is posted until it connects, and then every call that can be sent is posted in the order made.",
		authority: "test/api.test.ts, \"holds main-thread calls until the UI connects, then sends them in order\"; CHANGELOG.md 0.0.3, \"Queue calls from main thread until UI thread is connected\".",
		limits: "The UI connects once, and no call is made while the connect message is in transit.",
	},
	histories,
	resolve,
	model,
	reached,
	driver,
	check: startupCheck,
	calibrations: [{
		name: "an early call is never posted",
		law: "startup",
		history: { constructed: "calls before the UI connects" },
		corrupt: corruptLast((last) => ({ ...last, posted: last.posted.slice(1) })),
	}, {
		name: "early calls are posted out of order",
		law: "startup",
		history: { constructed: "calls before the UI connects" },
		corrupt: corruptLast((last) => ({ ...last, posted: [...last.posted].reverse() })),
	}],
});

oracleProperty({
	id: "call: throws",
	owns: ["src/api.ts"],
	law: {
		statement: "call() throws exactly when an argument can't be sent, connected or not, and then nothing else changes; otherwise call(), receive() and ignore() return, and nothing is thrown unhandled in either thread.",
		authority: "README.md, API: call() \"Returns a promise\", and its parameters \"must be of types that can be passed through postMessage()\". Decision by John Dunning (GitHub fwextensions), 2026-12-14: a call that can't be sent throws, also before the UI connects, so it fails early.",
		limits: "The unsendable argument is always a function, and \"can't be sent\" is what structuredClone() rejects.",
	},
	histories,
	resolve,
	model,
	reached,
	driver,
	check: throwsCheck,
	calibrations: [{
		name: "an unsendable call returns a promise",
		law: "throws",
		history: { constructed: "an unsendable call once connected" },
		corrupt: corruptLast((last) => ({ ...last, outcomes: last.outcomes.map((outcome) => outcome === "threw" ? "pending" : outcome) })),
	}, {
		name: "a message handler throws",
		law: "throws",
		history: { constructed: "answers in both directions" },
		corrupt: corruptLast((last) => ({ ...last, errors: ["main message: boom"] })),
	}],
});
