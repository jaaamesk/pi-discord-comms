import type { DiscordRest } from "./rest.ts";
import type { ClickVerdict, Verdict } from "./ask-bridge.ts";
import {
  ButtonStyle,
  COLORS,
  EMBED_DESCRIPTION_LIMIT,
  buildEmbed,
  clip,
  disabledRows,
  type ActionRow,
  type Button,
  type Embed,
  type Interaction,
  type MessagePayload,
} from "./types.ts";

// The answering half of rpiv's questionnaire door. @juicesharp/rpiv-ask-user-question blocks
// the run inside `ctx.ui.custom()` and publishes its whole contract on Pi's event bus: one
// outbound prompt, one outbound blocked pair, one inbound answer channel, one inbound verdict
// channel. This module renders each questionnaire as one embed per question, accumulates
// answers per question, and emits the single all-or-nothing answer payload rpiv demands, so
// the terminal and Discord are two surfaces on one questionnaire and whoever gets there first
// wins.
//
// It never ends a questionnaire the asker has not ended: no answering on a timer (rpiv has no
// deadline, and `cancel:true` tells the model the user declined), no guessing which question an
// ambiguous reply was meant for. `!cancel` and the Cancel button are the only decline paths and
// both are explicit user intent.
//
// The channel strings and payload shapes are restated below rather than imported: rpiv is not
// a dependency of this package (ask-bridge.ts restates the fork's bridge contract the same
// way), and rpiv's stability policy — immutable channel names, append-only payloads — makes
// hardcoding them safe against drift.

/** The slice of Pi's event bus this bridge uses (harness `dist/core/event-bus.d.ts`). */
type EventBusLike = {
  on(channel: string, handler: (data: unknown) => void): () => void;
  emit(channel: string, data: unknown): void;
};

const PROMPT_CHANNEL = "rpiv:ask-user:prompt";
const BLOCKED_CHANNEL = "rpiv:ask-user:blocked";
const ANSWER_CHANNEL = "rpiv:ask-user:answer";
const VERDICT_CHANNEL = "rpiv:ask-user:answer-result";

/** Question buttons carry this rather than the approvals' `pi:` or the fork's `ask:` prefix. */
const BUTTON_PREFIX = "rpiv";

type RpivOption = { label: string; description: string; hasPreview: boolean };
type RpivQuestion = { question: string; header: string; multiSelect: boolean; options: RpivOption[] };

/** One question's answer, as rpiv's `rpiv:ask-user:answer` takes it. */
type AnswerEntry = { questionIndex: number; optionIndexes?: number[]; text?: string };
type AnswerPayload = { toolCallId: string; requestId?: string; answers?: AnswerEntry[]; cancel?: boolean };

/** rpiv's reject codes. Branch on these; `reason` is for humans and its wording may change. */
type RejectCode = "not_found" | "invalid_payload" | "invalid_answer" | "unsupported_host";

/** What has been tapped or typed for one question so far; the next answer overwrites it. */
type Pending = { options: number[]; text?: string };

type Slot = {
  /** The Discord message carrying this question's embed, once it has been sent. */
  message?: string;
  rows: ActionRow[];
  /** Writes to this message run one at a time, in event order. */
  writing?: Promise<void>;
};

type Tracked = {
  toolCallId: string;
  questions: RpivQuestion[];
  /** One message per question (owner decision, PLAN §9). Question 1's message is the
   *  read-only mirror upgraded in place when index.ts handed the mirror's id over. */
  slots: Slot[];
  /** Accumulated per question until submit: rpiv applies every question or nothing. */
  pending: (Pending | undefined)[];
  /** Set once an embed shows an outcome, so a later event cannot replace it with something vaguer. */
  outcome?: Embed;
  /** The verdict for the emit in flight. rpiv emits it synchronously inside `emit`, so it is
   *  settled before `submit()`/`cancelEntry()` read it back here. */
  verdict?: { ok: boolean; code?: RejectCode; reason?: string };
  /** What the in-flight submit answers for, so the outcome embed can say what was sent. */
  submittedLabel?: string;
  submittedCancel?: boolean;
  /** Last refusal shown on the embeds; the next answer action clears it. */
  refusal?: string;
  /** RPC-host questionnaire: answered in the terminal, shown read-only here. */
  mirrorOnly?: boolean;
  hostNoted?: boolean;
};

const ALREADY = "That questionnaire is already answered, so nothing changed. Check the terminal, or the outcome on the embeds.";
const NOT_TAKEN = "Nothing was answered here: the terminal answered first, or the questionnaire closed. Check the terminal.";
const READ_ONLY = "This questionnaire is answered in the terminal — Discord shows it read-only.";

/**
 * Questionnaires raised by @juicesharp/rpiv-ask-user-question, rendered as embeds and
 * answerable by button or reply. Nothing here owns a questionnaire: it renders what the bus
 * says and reports what happened, including when the answer went to the terminal first.
 */
export class RpivBridge {
  private readonly rest: DiscordRest;
  private readonly tag: string;
  private readonly channel: () => string | undefined;
  private readonly events: EventBusLike;
  private readonly log: (message: string, warning?: boolean) => void;
  private readonly footer: () => string;
  private readonly tracked = new Map<string, Tracked>();
  /** Mirror message ids index.ts captured for tool calls whose prompt has not arrived yet. */
  private readonly pendingMirrors = new Map<string, string>();
  /** Short id -> toolCallId, only for ids long enough to overflow Discord's custom_id limit. */
  private readonly shortIds = new Map<string, string>();
  private readonly unsubscribes: (() => void)[] = [];
  private verdictLine = "none yet";

  constructor(deps: {
    rest: DiscordRest;
    tag: string;
    channel: () => string | undefined;
    events: EventBusLike;
    log: (message: string, warning?: boolean) => void;
    footer?: () => string;
  }) {
    this.rest = deps.rest;
    this.tag = deps.tag;
    this.channel = deps.channel;
    this.events = deps.events;
    this.log = deps.log;
    this.footer = deps.footer ?? (() => deps.tag);
    this.unsubscribes = [
      deps.events.on(PROMPT_CHANNEL, this.onPrompt),
      deps.events.on(BLOCKED_CHANNEL, this.onBlocked),
      deps.events.on(VERDICT_CHANNEL, this.onVerdict),
    ];
  }

  /** Stop listening. Posted embeds keep their last state: the gateway is going away with us. */
  close(): void {
    for (const off of this.unsubscribes) off();
    this.unsubscribes.length = 0;
    this.tracked.clear();
    this.pendingMirrors.clear();
    this.shortIds.clear();
  }

  get openCount(): number {
    return this.tracked.size;
  }

  /** "ok" or the last reject code, for the /discord status line. */
  get lastVerdict(): string {
    return this.verdictLine;
  }

  /** index.ts hands the read-only mirror's message id over here, so the prompt event can edit
   *  it into the live first question instead of posting a second message for it. */
  handMirror(toolCallId: string, messageId: string): void {
    this.pendingMirrors.set(toolCallId, messageId);
  }

  // ---- bus listeners ------------------------------------------------------------------------
  // rpiv emits from inside its own handlers and the bus dispatches synchronously, so every
  // listener settles its state synchronously and only queues the Discord writes. A throwing
  // listener must never break rpiv's emit: everything below is wrapped, and the bus's own
  // error-swallowing wrapper is the backstop, not the plan.

  private readonly onPrompt = (data: unknown): void => {
    try {
      if (!isRecord(data)) return;
      const toolCallId = typeof data.toolCallId === "string" ? data.toolCallId : undefined;
      // A prompt without an id names no questionnaire we could ever answer: drop it rather
      // than render a question that can never be settled.
      if (toolCallId === undefined) {
        this.log("an rpiv prompt carried no tool call id, so it cannot be answered from Discord", true);
        return;
      }
      if (this.tracked.has(toolCallId)) {
        this.log("an rpiv prompt arrived twice for the same tool call", true);
        return;
      }
      const questions = Array.isArray(data.questions) ? data.questions.filter(isRecord).map(toQuestion) : [];
      if (!questions.length) return;
      const entry: Tracked = {
        toolCallId,
        questions,
        slots: questions.map(() => ({ rows: [] })),
        pending: questions.map(() => undefined),
      };
      const mirror = this.pendingMirrors.get(toolCallId);
      if (mirror !== undefined) entry.slots[0]!.message = mirror;
      this.pendingMirrors.delete(toolCallId);
      this.tracked.set(toolCallId, entry);
      void this.renderEntry(entry).catch((err: Error) => this.log(`could not post question embeds — ${err.message}`, true));
    } catch (err) {
      this.log(`could not track an rpiv prompt — ${(err as Error).message}`, true);
    }
  };

  private readonly onBlocked = (data: unknown): void => {
    try {
      // `active: true` brackets the wait the prompt already opened; only the close renders.
      if (!isRecord(data) || data.active !== false) return;
      const toolCallId = typeof data.toolCallId === "string" ? data.toolCallId : undefined;
      if (toolCallId === undefined) return;
      const entry = this.tracked.get(toolCallId);
      // A close for a questionnaire we never saw: nothing to render. Its absence is tolerated
      // the same way — host teardown can skip it entirely — so this is the close we act on,
      // never the only signal that something ended.
      if (!entry) return;
      if (!entry.outcome) {
        entry.outcome = outcomeEmbed(entry, "closed", undefined, this.footer());
        void this.writeOutcome(entry).catch((err: Error) => this.log(`could not update a question embed — ${err.message}`, true));
      }
      this.tracked.delete(toolCallId);
    } catch (err) {
      this.log(`could not close an rpiv questionnaire — ${(err as Error).message}`, true);
    }
  };

  private readonly onVerdict = (data: unknown): void => {
    try {
      if (!isRecord(data)) return;
      const ok = data.ok === true;
      const code = isRejectCode(data.code) ? data.code : undefined;
      const reason = typeof data.reason === "string" ? data.reason : undefined;
      this.verdictLine = ok ? "ok" : (code ?? "rejected");
      const toolCallId = typeof data.toolCallId === "string" ? data.toolCallId : undefined;
      const entry = toolCallId !== undefined ? this.tracked.get(toolCallId) : undefined;
      if (!entry) return;
      entry.verdict = { ok, code, reason };
      if (ok) {
        entry.outcome = outcomeEmbed(entry, entry.submittedCancel ? "declined" : "answered", entry.submittedLabel, this.footer());
        void this.writeOutcome(entry).catch((err: Error) => this.log(`could not update a question embed — ${err.message}`, true));
        return;
      }
      if (code === "not_found") {
        // Benign, not an alarm: the terminal user won the race, or the questionnaire closed.
        entry.outcome = outcomeEmbed(entry, "away", undefined, this.footer());
        void this.writeOutcome(entry).catch((err: Error) => this.log(`could not update a question embed — ${err.message}`, true));
        return;
      }
      if (code === "unsupported_host") {
        if (!entry.hostNoted) {
          entry.hostNoted = true;
          this.log("an rpiv questionnaire runs in the terminal host's own dialogs — Discord switched it to read-only", true);
        }
        entry.mirrorOnly = true;
        void this.renderEntry(entry).catch((err: Error) => this.log(`could not update a question embed — ${err.message}`, true));
        return;
      }
      // invalid_answer / invalid_payload: the questionnaire stays open, and the refusal has to
      // be visible — a silent refusal is indistinguishable from a delivered answer.
      entry.refusal = `${code ?? "rejected"}${reason !== undefined ? `: ${reason}` : ""}`;
      void this.renderEntry(entry).catch((err: Error) => this.log(`could not update a question embed — ${err.message}`, true));
    } catch (err) {
      this.log(`could not apply an answer verdict — ${(err as Error).message}`, true);
    }
  };

  // ---- clicks -------------------------------------------------------------------------------

  /** Route a button click on one of our questionnaire buttons. `unknown` means it is not ours. */
  async handle(interaction: Interaction): Promise<ClickVerdict> {
    const [app, tag, rawId, ...rest] = (interaction.data?.custom_id ?? "").split(":");
    if (app !== BUTTON_PREFIX || tag !== this.tag) return { kind: "unknown" };
    const entry = this.entryFor(rawId);
    // Gone from the map means closed, and the router's stale text is the right answer for that.
    if (!entry) return { kind: "unknown" };
    if (entry.outcome) return { kind: "refused", note: ALREADY };
    if (entry.mirrorOnly) return { kind: "refused", note: READ_ONLY };

    const choice = rest.join(":");
    if (choice === "submit") return this.submit(entry, submitLabel(entry), interaction.message?.id);
    if (choice === "cancel") return this.cancelEntry(entry, interaction.message?.id);
    const index = Number(choice);
    if (!Number.isInteger(index) || index < 0) return { kind: "unknown" };
    // One message per question: the clicked message is what says which question was tapped.
    const messageId = interaction.message?.id;
    const slot = messageId === undefined ? -1 : entry.slots.findIndex((s) => s.message === messageId);
    if (slot < 0) return { kind: "refused", note: "That button does not belong to a question I can see any more. Reply with a number instead." };
    const question = entry.questions[slot]!;
    if (!question.options[index]) return { kind: "refused", note: "Its options changed since this embed was posted. Read it again, then reply with a number." };
    const current = entry.pending[slot]?.options ?? [];
    // Taps accumulate on a multi-select question (the AskBridge pattern); a tap on a
    // single-select question replaces whatever was pending there.
    const options = question.multiSelect && current.includes(index) ? current.filter((n) => n !== index) : question.multiSelect ? [...current, index] : [index];
    return this.answerQuestion(entry, slot, { options }, interaction.message?.id);
  }

  // ---- inbound text -------------------------------------------------------------------------

  /**
   * Channel text, considered before it becomes a chat message. Undefined means this is nothing
   * to answer and the agent should receive it — the fall-through that the original bug lost.
   */
  async inbound(text: string): Promise<Verdict | undefined> {
    const command = text.match(/^\s*(\S+)/)?.[1]?.toLowerCase() ?? "";
    const argument = text.trim().slice(command.length).trim();
    // The way out of the answer path, so it is answered before any of it, whether or not a
    // questionnaire is open: `!chat <text>` is never an answer.
    if (command === "!chat") {
      return argument ? { kind: "chat", text: argument } : { kind: "refused", note: "!chat <text> sends to the agent instead of answering." };
    }
    const open = [...this.tracked.values()].filter((entry) => !entry.outcome && !entry.mirrorOnly);
    if (!open.length) return undefined;
    if (command.startsWith("!")) {
      if (command !== "!cancel") return undefined;
      if (open.length > 1)
        return { kind: "refused", note: `${open.length} rpiv questionnaires are open and !cancel cannot tell which one to decline. Answer them in the terminal, or use !chat <text> for the agent.\n${listing(open)}` };
      return this.cancelEntry(open[0]!);
    }
    return this.answer(open, text);
  }

  /** Which question a reply belongs to, and what is left of it once an address is stripped. */
  private async answer(open: Tracked[], text: string): Promise<Verdict> {
    const all = open.flatMap((entry) => entry.questions.map((_q, i) => ({ entry, i })));
    const lacking = all.filter(({ entry, i }) => !hasAnswer(entry.pending[i]));
    const numbers = [...new Set(all.map(({ i }) => i + 1))];
    const address = splitAddress(text, numbers);

    let target: { entry: Tracked; i: number };
    if (address.number !== undefined) {
      const found = all.filter(({ i }) => i + 1 === address.number);
      if (found.length > 1)
        return { kind: "refused", note: `Both questionnaires in flight have a question ${address.number}, so that address fits both. Answer it in the terminal, or use !chat <text> for the agent.\n${listing(open)}` };
      if (!found.length) return { kind: "refused", note: `There is no question ${address.number} open here.\n${listing(open)}` };
      target = found[0]!;
    } else if (lacking.length === 1 || all.length === 1) {
      // One question waiting with no answer yet: nothing to guess, so take the reply. One
      // question that already has an answer: a bare reply overwrites it, which is the friendly
      // reading of "re-answering overwrites the pending entry".
      target = lacking.length === 1 ? lacking[0]! : all[0]!;
    } else {
      return {
        kind: "refused",
        note: `More than one question is waiting, and an unaddressed answer would be a guess. Put the question's number in front of your answer, for example \`q2 ${clip(text.replace(/\s+/g, " "), 40)}\`.\n${listing(open)}`,
      };
    }

    const { entry, i } = target;
    const body = (address.number !== undefined ? address.body : text).trim();
    if (!body) return { kind: "refused", note: "Type your answer, or tap an option on the question's embed." };
    return this.answerWith(entry, i, body);
  }

  /** A text reply that reached a particular question: work out which answer it is. */
  private async answerWith(entry: Tracked, i: number, body: string): Promise<ClickVerdict> {
    const question = entry.questions[i]!;
    const parts = body.split(",").map((part) => part.trim()).filter(Boolean);
    if (parts.length && parts.every((part) => /^\d+$/.test(part))) {
      const indexes = parts.map((part) => Number(part) - 1);
      const outOfRange = indexes.find((n) => n < 0 || n >= question.options.length);
      if (outOfRange !== undefined)
        return { kind: "refused", note: `There is no option ${outOfRange + 1} here. Reply with a number from 1 to ${question.options.length}, or your own words.\n${optionList(question)}` };
      if (!question.multiSelect && indexes.length > 1) return { kind: "refused", note: "This question takes one answer, not several. Reply with a single number or your own words." };
      return this.answerQuestion(entry, i, { options: [...new Set(indexes)] });
    }
    // A number nobody offered is a misread rather than a freeform answer. Silently answering
    // "9" would be worse than asking again.
    if (/^\d+$/.test(body))
      return { kind: "refused", note: `There is no option ${body} here. Reply with a number from 1 to ${question.options.length}, or your own words.\n${optionList(question)}` };
    return this.answerQuestion(entry, i, { options: [], text: body });
  }

  // ---- answering -----------------------------------------------------------------------------

  /** Record an answer for one question. A single-question questionnaire has nothing to
   *  accumulate: answering it is submitting it, the same instant a terminal answer resolves.
   *  Several questions wait for the explicit Send (owner decision, PLAN §9). A multi-select
   *  tap is the one exception at one question too: taps accumulate until Send, which is the
   *  mis-tap protection the decision was for and what rpiv's own TUI submit step does. */
  private async answerQuestion(entry: Tracked, i: number, pending: Pending, requestId?: string): Promise<ClickVerdict> {
    if (entry.outcome) return { kind: "refused", note: ALREADY };
    entry.pending[i] = pending;
    entry.refusal = undefined;
    await this.renderSlot(entry, i);
    const complete = !entry.questions[i]!.multiSelect || pending.text !== undefined;
    if (entry.questions.length === 1 && complete) return this.submit(entry, pendingLabel(entry.questions[i]!, pending), requestId);
    const note = pending.text !== undefined ? "answer noted" : `picked ${pending.options.map((n) => n + 1).join(", ") || "nothing"}`;
    return { kind: "toggled", note: `${note} — Send when every question is answered.` };
  }

  /** Emit the one all-or-nothing answer payload. rpiv answers synchronously: the verdict has
   *  already been applied to `entry` by the time `emit` returns. */
  private async submit(entry: Tracked, label: string, requestId?: string): Promise<ClickVerdict> {
    if (entry.outcome) return { kind: "refused", note: ALREADY };
    const unanswered = entry.questions.map((_q, i) => (hasAnswer(entry.pending[i]) ? undefined : i + 1)).filter((n): n is number => n !== undefined);
    if (unanswered.length) {
      const who = unanswered.length === 1 ? `Question ${unanswered[0]}` : `Questions ${unanswered.join(", ")}`;
      return { kind: "refused", note: `${who} ${unanswered.length === 1 ? "is" : "are"} still unanswered, and rpiv answers all questions or nothing. ${unanswered.length === 1 ? "Answer it" : "Answer them"}, or !cancel to decline.` };
    }
    const answers: AnswerEntry[] = entry.questions.map((question, i) => toEntry(i, question, entry.pending[i]!));
    entry.submittedLabel = label;
    entry.submittedCancel = false;
    this.events.emit(ANSWER_CHANNEL, { toolCallId: entry.toolCallId, ...(requestId !== undefined ? { requestId } : {}), answers } satisfies AnswerPayload);
    return this.afterVerdict(entry, label);
  }

  /** Decline, exactly as Esc does: the model is told the user declined. Never on a timer. */
  private async cancelEntry(entry: Tracked, requestId?: string): Promise<ClickVerdict> {
    if (entry.outcome) return { kind: "refused", note: ALREADY };
    entry.submittedCancel = true;
    entry.submittedLabel = undefined;
    this.events.emit(ANSWER_CHANNEL, { toolCallId: entry.toolCallId, ...(requestId !== undefined ? { requestId } : {}), cancel: true } satisfies AnswerPayload);
    return this.afterVerdict(entry, "cancelled, the same as Escape at the keyboard");
  }

  /** Turn the verdict rpiv emitted synchronously into what the clicker or replier is told. */
  private afterVerdict(entry: Tracked, okNote: string): ClickVerdict {
    const verdict = entry.verdict;
    entry.verdict = undefined;
    if (verdict?.ok) {
      this.log(`answered an rpiv questionnaire from Discord: ${okNote}`);
      return { kind: "answered", note: okNote };
    }
    if (!verdict) return this.refused("rpiv returned no verdict for the answer, so nothing is known to have been applied.");
    if (verdict.code === "not_found") return { kind: "refused", note: NOT_TAKEN };
    if (verdict.code === "unsupported_host") return { kind: "refused", note: READ_ONLY };
    const detail = verdict.reason !== undefined ? `: ${clip(verdict.reason, 200)}` : "";
    return this.refused(`rpiv refused the answer (${verdict.code}${detail}) — nothing was applied, so the questions are still live.`);
  }

  private refused(why: string): ClickVerdict {
    this.log(why, true);
    return { kind: "refused", note: why };
  }

  // ---- rendering -----------------------------------------------------------------------------

  private async renderEntry(entry: Tracked): Promise<void> {
    for (let i = 0; i < entry.questions.length; i++) await this.renderSlot(entry, i);
  }

  private async renderSlot(entry: Tracked, i: number): Promise<void> {
    const slot = entry.slots[i]!;
    // A mirror-only questionnaire offers no buttons at all: a button that cannot be settled is
    // worse than a button never offered (the ask-mirror rule).
    slot.rows = entry.mirrorOnly ? [] : this.rowsFor(entry, i);
    await this.write(slot, { embeds: [questionEmbed(entry, i, this.footer())], components: slot.rows });
  }

  /**
   * One button per option, 5 per row and 5 rows at most, plus Send and Cancel on the last
   * question's embed. Past what Discord allows the option buttons are dropped rather than cut
   * off — a partial option list is worse than none — but the last question keeps its Send and
   * Cancel, because a multi-question questionnaire has no other submit path.
   */
  private rowsFor(entry: Tracked, i: number): ActionRow[] {
    const question = entry.questions[i]!;
    const rows: ActionRow[] = [];
    question.options.forEach((_option, oi) => {
      if (!rows.length || rows[rows.length - 1]!.components.length === 5) rows.push({ type: 1, components: [] });
      const picked = entry.pending[i]?.options.includes(oi) ?? false;
      rows[rows.length - 1]!.components.push(
        this.button(entry.toolCallId, String(oi), `${picked ? "✅ " : ""}${clip(question.options[oi]!.label, 90)}`, picked ? ButtonStyle.Success : ButtonStyle.Primary),
      );
    });
    if (rows.length > 5) rows.length = 0;
    if (i === entry.questions.length - 1)
      rows.push({ type: 1, components: [this.button(entry.toolCallId, "submit", "Send", ButtonStyle.Success), this.button(entry.toolCallId, "cancel", "Cancel", ButtonStyle.Danger)] });
    return rows;
  }

  /** `rpiv:<tag>:<toolCallId>:<choice>`. Discord caps custom_id at 100 chars: Pi tool-call ids
   *  are short, but a longer id must not silently truncate into another questionnaire's
   *  button, so an overflowing id gets a short hash key that maps back on click. */
  private button(toolCallId: string, choice: string, label: string, style: Button["style"]): Button {
    const full = `${BUTTON_PREFIX}:${this.tag}:${toolCallId}:${choice}`;
    if (full.length <= 100) return { type: 2, style, label: clip(label, 90), custom_id: full };
    let short = `h${fnv1a(toolCallId)}`;
    for (let n = 1; this.shortIds.get(short) !== undefined && this.shortIds.get(short) !== toolCallId; n++) short = `h${fnv1a(toolCallId)}${n}`;
    this.shortIds.set(short, toolCallId);
    return { type: 2, style, label: clip(label, 90), custom_id: `${BUTTON_PREFIX}:${this.tag}:${short}:${choice}` };
  }

  private entryFor(rawId: string): Tracked | undefined {
    const short = this.shortIds.get(rawId);
    return this.tracked.get(rawId) ?? (short !== undefined ? this.tracked.get(short) : undefined);
  }

  private async writeOutcome(entry: Tracked): Promise<void> {
    const outcome = entry.outcome;
    if (!outcome) return;
    for (const slot of entry.slots) await this.write(slot, { embeds: [outcome], components: disabledRows(slot.rows) });
  }

  private async write(slot: Slot, payload: MessagePayload): Promise<void> {
    const channel = this.channel();
    if (!channel) return;
    // One write in flight per message, in the order the events arrived: the asker can emit a
    // close before an open has finished sending, and that must not post a second embed for one
    // question or let an older render land after a newer one.
    const queued = (slot.writing ?? Promise.resolve()).then(async () => {
      try {
        if (slot.message) await this.rest.edit(channel, slot.message, payload);
        else slot.message = (await this.rest.send(channel, payload)).id;
      } catch (err) {
        // A question we cannot render is still a question in the terminal: worth saying, but
        // not worth failing the ask over, and the next event for it retries the send.
        this.log(`could not post a question embed — ${(err as Error).message}`, true);
      }
    });
    slot.writing = queued;
    await queued;
  }
}

// ---- payload plumbing ------------------------------------------------------------------------

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

const isRejectCode = (v: unknown): v is RejectCode => v === "not_found" || v === "invalid_payload" || v === "invalid_answer" || v === "unsupported_host";

/** A pending entry counts as an answer only when it actually carries one: untapping the last
 *  option of a multi-select leaves an entry rpiv would reject (empty indexes, no text), and the
 *  question is unanswered again until something real lands. */
const hasAnswer = (pending: Pending | undefined): boolean => pending !== undefined && (pending.options.length > 0 || pending.text !== undefined);

/** The bus carries unknown data: read the payload the way rpiv's own listeners read it. */
const toQuestion = (q: Record<string, unknown>): RpivQuestion => ({
  question: typeof q.question === "string" ? q.question : "",
  header: typeof q.header === "string" ? q.header : "",
  multiSelect: q.multiSelect === true,
  options: (Array.isArray(q.options) ? q.options : []).filter(isRecord).map((o) => ({
    label: typeof o.label === "string" && o.label ? o.label : "(unlabelled option)",
    description: typeof o.description === "string" ? o.description : "",
    hasPreview: o.hasPreview === true,
  })),
});

const toEntry = (questionIndex: number, question: RpivQuestion, pending: Pending): AnswerEntry => {
  if (pending.text !== undefined) {
    // Multi-select allows checked options and text together; single-select takes one or the
    // other, and the state machine above never lets both be set there.
    return question.multiSelect && pending.options.length ? { questionIndex, optionIndexes: [...pending.options], text: pending.text } : { questionIndex, text: pending.text };
  }
  return { questionIndex, optionIndexes: [...pending.options] };
};

const fnv1a = (s: string): string => {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
};

/**
 * `q2 <answer>`, `2: <answer>`, `2. <answer>`. A bare number is never an address: on its own
 * it is an option choice. Same shape as ask-bridge's, with question numbers 1-based for
 * humans; the `q` form is honoured even when no such question is open, so a typo gets the
 * addressing hint instead of answering something else.
 */
function splitAddress(text: string, numbers: number[]): { number?: number; body: string } {
  const explicit = text.match(/^\s*q\s*(\d+)\b[.:]?\s*([\s\S]*)$/i);
  if (explicit) return { number: Number(explicit[1]), body: explicit[2] ?? "" };
  const punctuated = text.match(/^\s*(\d+)\s*[:.]\s*([\s\S]*)$/);
  if (punctuated && numbers.includes(Number(punctuated[1]))) return { number: Number(punctuated[1]), body: punctuated[2] ?? "" };
  const spaced = text.match(/^\s*(\d+)\s+([^ ].*)$/);
  if (spaced && numbers.includes(Number(spaced[1]))) return { number: Number(spaced[1]), body: spaced[2] ?? "" };
  return { body: text };
}

const optionList = (question: RpivQuestion): string => question.options.map((option, i) => `${i + 1}. ${clip(option.label, 60)}`).join(" · ");

/** What every open questionnaire is waiting on, so a refused address can name the questions. */
const listing = (open: Tracked[]): string =>
  open
    .map((entry) => `· ${entry.questions.map((q, i) => `${i + 1} ${clip(q.question.replace(/\s+/g, " "), 60)}${hasAnswer(entry.pending[i]) ? " (answered)" : ""}`).join(" · ")}`)
    .join("\n");

const pendingLabel = (question: RpivQuestion, pending: Pending): string => {
  if (pending.text !== undefined) return `“${clip(pending.text, 120)}”`;
  return pending.options.map((n) => `“${clip(question.options[n]!.label, 60)}”`).join(" + ");
};

const submitLabel = (entry: Tracked): string =>
  entry.questions.map((q, i) => {
    const pending = entry.pending[i];
    return `${i + 1}. ${pending ? pendingLabel(q, pending) : "(unanswered)"}`;
  }).join(" · ");

const optionLines = (question: RpivQuestion, pending: Pending | undefined): string =>
  question.options
    .map((option, i) => `${pending?.options.includes(i) ? "✅ " : ""}${i + 1}. ${clip(option.label, 200)}${option.description ? ` — ${clip(option.description, 300)}` : ""}${option.hasPreview ? " · has preview" : ""}`)
    .join("\n");

const pendingLine = (question: RpivQuestion, pending: Pending | undefined): string => {
  if (!pending) return "";
  if (pending.text !== undefined) return `your answer: ${clip(pending.text, 300)}`;
  if (!pending.options.length) return "";
  const picked = pending.options.map((n) => `${n + 1}. ${clip(question.options[n]!.label, 60)}`).join(", ");
  return `picked: ${picked}`;
};

const hints = (entry: Tracked, i: number): string[] => {
  const question = entry.questions[i]!;
  const lines: string[] = [];
  if (question.multiSelect) lines.push("Tap options to pick several, then `Send` · or reply with the numbers, like `1,3` · `!cancel` declines");
  else lines.push("Reply with a number or your own answer · `!cancel` declines");
  if (entry.questions.length > 1) lines.push(`To answer this one from here: \`q${i + 1} <your answer>\``);
  if (entry.refusal) lines.push(`⚠️ last answer refused — ${clip(entry.refusal, 300)}`);
  if (entry.mirrorOnly) lines.push(READ_ONLY);
  return lines;
};

const questionEmbed = (entry: Tracked, i: number, footer: string): Embed => {
  const question = entry.questions[i]!;
  const parts = [question.question, optionLines(question, entry.pending[i]), pendingLine(question, entry.pending[i]), hints(entry, i).join("\n")].filter((part) => part.trim());
  // The how-to-reply lines are what a phone can work out with; when the body will not fit,
  // they give way before the question and its options do.
  const withHints = parts.join("\n\n");
  const description = withHints.length <= EMBED_DESCRIPTION_LIMIT ? withHints : parts.slice(0, -1).join("\n\n");
  const title = `${clip(question.header || question.question, 60)} · ${i + 1}/${entry.questions.length}`;
  return buildEmbed(footer, `🗣 ${clip(title, 250)}`, description, COLORS.warning);
};

type OutcomeKind = "answered" | "declined" | "away" | "closed";

const outcomeEmbed = (entry: Tracked, kind: OutcomeKind, label: string | undefined, footer: string): Embed => {
  const titles: Record<OutcomeKind, string> = {
    answered: "✅ Answered from Discord",
    declined: "🛑 Declined from Discord",
    away: "⏹ Answered away from Discord",
    closed: "⏹ Closed away from Discord",
  };
  const bodies: Record<OutcomeKind, string> = {
    answered: label ? `Answered: ${clip(label, 1000)}.` : "Answered from Discord.",
    declined: "Declined, the same as Escape at the keyboard: the model is told the user declined.",
    away: "It was answered at the terminal first, or closed. Nothing here changed it.",
    closed: "It ended outside Discord — answered at the terminal, cancelled, or the run moved on. Nothing here changed it.",
  };
  const first = clip(entry.questions[0]?.question ?? "", 300);
  return buildEmbed(footer, titles[kind], `${first}\n\n${bodies[kind]}`, kind === "answered" ? COLORS.success : COLORS.info);
};
