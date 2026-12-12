// rpiv questionnaire tests, run with no Discord and no @juicesharp/rpiv-ask-user-question.
// A fake event bus stands in for Pi's (sync dispatch in registration order, handler errors
// swallowed — both semantics matter here: the verdict must be settled inside the bridge's own
// emit, and a throwing listener must never break rpiv's emit). A fake answer channel restates
// rpiv's all-or-nothing validation, and a fake REST client records every embed sent and edited.
// Run: tsx test/rpiv-bridge.ts
import { RpivBridge } from "../extensions/discord-comms/rpiv-bridge.ts";
import { ApprovalBroker } from "../extensions/discord-comms/approvals.ts";
import { createInteractionRouter } from "../extensions/discord-comms/interactions.ts";
import type { Config } from "../extensions/discord-comms/config.ts";
import { EPHEMERAL, type Interaction } from "../extensions/discord-comms/types.ts";

// Channel strings and payload shapes restated here the same way the bridge restates them:
// copied from rpiv v2.16.0's events.ts / the protocol spec, not imported.
const PROMPT = "rpiv:ask-user:prompt";
const BLOCKED = "rpiv:ask-user:blocked";
const ANSWER = "rpiv:ask-user:answer";
const VERDICT = "rpiv:ask-user:answer-result";

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

type Question = { question: string; header: string; multiSelect: boolean; options: { label: string; description: string; hasPreview: boolean }[] };
type AnswerEntry = { questionIndex: number; optionIndexes?: number[]; text?: string };
type AnswerPayload = { toolCallId: string; requestId?: string; answers?: AnswerEntry[]; cancel?: boolean };
type VerdictShape = { ok: boolean; code?: string; reason?: string };

type BusHandler = (data: unknown) => void;

/** Pi's bus, hand-rolled: sync dispatch in registration order, handler errors swallowed. */
function fakeBus() {
  const handlers = new Map<string, BusHandler[]>();
  return {
    on(channel: string, handler: BusHandler) {
      const list = handlers.get(channel) ?? [];
      list.push(handler);
      handlers.set(channel, list);
      return () => {
        const at = list.indexOf(handler);
        if (at >= 0) list.splice(at, 1);
      };
    },
    emit(channel: string, data: unknown) {
      for (const handler of [...(handlers.get(channel) ?? [])]) {
        try {
          handler(data);
        } catch {}
      }
    },
  };
}

function fakeRest(opts: { sendFails?: boolean; editFails?: boolean } = {}) {
  const sent: any[] = [];
  const edited: any[] = [];
  const acked: number[] = [];
  const followups: any[] = [];
  return {
    sent,
    edited,
    acked,
    followups,
    api: {
      send: async (_channel: string, payload: any) => {
        if (opts.sendFails) throw new Error("HTTP 500 Internal Server Error");
        sent.push(payload);
        return { id: `m${sent.length}` };
      },
      edit: async (_channel: string, id: string, payload: any) => {
        if (opts.editFails) throw new Error("HTTP 500 Internal Server Error");
        edited.push({ id, payload });
        return { id };
      },
      interactionAck: async (_interaction: Interaction, type: number) => {
        acked.push(type);
      },
      interactionFollowup: async (_interaction: Interaction, payload: any) => {
        followups.push(payload);
        return { id: "f1" };
      },
    } as never,
  };
}

/** A compact mirror of rpiv's resolveExternalAnswer: all questions answered exactly once,
 *  indexes in range, single-select one-of, multi-select distinct, blank text rejected. */
function validate(payload: AnswerPayload, questions: Question[]): VerdictShape {
  if (payload.cancel === true)
    return payload.answers === undefined || payload.answers.length === 0
      ? { ok: true }
      : { ok: false, code: "invalid_payload", reason: "cancel takes no answers" };
  const answers = payload.answers;
  if (!Array.isArray(answers)) return { ok: false, code: "invalid_payload", reason: "answers must be an array" };
  const seen = new Set<number>();
  for (const answer of answers) {
    const i = answer.questionIndex;
    if (!Number.isInteger(i) || i < 0 || i >= questions.length) return { ok: false, code: "invalid_answer", reason: `questionIndex ${i} out of range` };
    if (seen.has(i)) return { ok: false, code: "invalid_answer", reason: `question ${i} answered twice` };
    seen.add(i);
    const question = questions[i]!;
    const picked = answer.optionIndexes ?? [];
    if (picked.some((n) => n < 0 || n >= question.options.length)) return { ok: false, code: "invalid_answer", reason: `question ${i}: option index out of range` };
    if (new Set(picked).size !== picked.length) return { ok: false, code: "invalid_answer", reason: `question ${i}: option index repeated` };
    if (answer.text !== undefined && answer.text.trim().length === 0) return { ok: false, code: "invalid_answer", reason: `question ${i}: text is blank` };
    if (picked.length === 0 && answer.text === undefined) return { ok: false, code: "invalid_answer", reason: `question ${i}: needs optionIndexes or text` };
    if (!question.multiSelect && picked.length > 1) return { ok: false, code: "invalid_answer", reason: `question ${i}: single-select takes one option` };
    if (!question.multiSelect && picked.length > 0 && answer.text !== undefined) return { ok: false, code: "invalid_answer", reason: `question ${i}: single-select takes optionIndexes or text, not both` };
  }
  for (let i = 0; i < questions.length; i++) if (!seen.has(i)) return { ok: false, code: "invalid_answer", reason: `no answer for question ${i}` };
  return { ok: true };
}

/** rpiv's answer channel, restated: validate, then emit exactly one verdict synchronously,
 *  inside the emit call — the timing the bridge's submit() depends on. */
function fakeRpiv(bus: ReturnType<typeof fakeBus>) {
  const open = new Map<string, Question[]>();
  const taken: AnswerPayload[] = [];
  let verdictFor: ((payload: AnswerPayload, questions: Question[]) => VerdictShape) | undefined;

  bus.on(ANSWER, (data) => {
    const payload = data as AnswerPayload;
    taken.push(payload);
    const questions = open.get(payload.toolCallId) ?? [];
    const verdict = verdictFor ? verdictFor(payload, questions) : validate(payload, questions);
    bus.emit(VERDICT, {
      ok: verdict.ok,
      ...(verdict.ok ? {} : { code: verdict.code, reason: verdict.reason }),
      ...(typeof payload.requestId === "string" ? { requestId: payload.requestId } : {}),
      toolCallId: payload.toolCallId,
    });
  });

  return {
    taken,
    /** Take over verdicts entirely, the way a lost race or an RPC host would. */
    setVerdict(fn: ((payload: AnswerPayload, questions: Question[]) => VerdictShape) | undefined) {
      verdictFor = fn;
    },
    open(toolCallId: string, questions: Question[]) {
      open.set(toolCallId, questions);
      bus.emit(PROMPT, { toolCallId, questions });
      bus.emit(BLOCKED, { active: true, toolCallId });
    },
    /** The universal close, as rpiv's finally emits it: answer, cancel, or error. */
    close(toolCallId: string) {
      open.delete(toolCallId);
      bus.emit(BLOCKED, { active: false, toolCallId });
    },
  };
}

// Fixtures copied from the protocol spec's prompt payload (rpiv v2.16.0, §2.1).
const library: Question = {
  question: "Which library should we use for date formatting?",
  header: "Library",
  multiSelect: false,
  options: [
    { label: "date-fns (Recommended)", description: "Tree-shakeable, modular", hasPreview: false },
    { label: "dayjs", description: "Moment-like API, small", hasPreview: true },
  ],
};
const features: Question = {
  question: "Which features do you want to enable?",
  header: "Features",
  multiSelect: true,
  options: [
    { label: "Caching", description: "In-memory TTL cache", hasPreview: false },
    { label: "Retries", description: "Exponential backoff", hasPreview: false },
  ],
};
const twoQuestions = [library, features];
const notify: Question = {
  question: "Who is notified?",
  header: "Notify",
  multiSelect: false,
  options: [
    { label: "Nobody", description: "", hasPreview: false },
    { label: "Everyone", description: "", hasPreview: false },
  ],
};

const cfg = { approvals: "dangerous", raceTerminal: false, approvalTimeoutMs: 5_000, level: "milestones", deliverAs: "followUp" } as Config;

function harness(rest = fakeRest()) {
  const bus = fakeBus();
  const notes: string[] = [];
  const log = (message: string, warning?: boolean) => notes.push(`${warning ? "warn" : "info"}: ${message}`);
  const bridge = new RpivBridge({ rest: rest.api, tag: "abcd", channel: () => "chan1", events: bus, log, footer: () => "footer" });
  const rpiv = fakeRpiv(bus);
  return { bus, rest, bridge, rpiv, notes, log };
}

/** A click as the gateway sends it, with the message id read back out of the embed it sits on. */
const click = (custom_id: string, messageId?: string, over: Record<string, unknown> = {}): Interaction =>
  ({
    id: "i1",
    token: "t1",
    application_id: "app1",
    type: 3,
    data: { custom_id, component_type: 2 },
    guild_id: "g1",
    channel_id: "chan1",
    message: messageId === undefined ? undefined : { id: messageId },
    member: { user: { id: "owner" } },
    ...over,
  }) as Interaction;

const buttons = (payload: any): string[] => (payload?.components ?? []).flatMap((row: any) => row.components.map((b: any) => b.custom_id));
const labels = (payload: any): string[] => (payload?.components ?? []).flatMap((row: any) => row.components.map((b: any) => b.label));
const enabled = (payload: any): boolean => (payload?.components ?? []).some((row: any) => row.components.some((b: any) => !b.disabled));
const body = (payload: any): string => JSON.stringify(payload?.embeds ?? payload?.content ?? "");
const last = (edited: any[]) => edited[edited.length - 1]!.payload;

const checks: Record<string, boolean> = {};

// --- 7. no questionnaire open: every reply falls through to the agent (the original bug) ----
{
  const h = harness();
  checks["inbound_falls_through_when_no_questionnaire_is_open"] =
    (await h.bridge.inbound("Canary")) === undefined &&
    (await h.bridge.inbound("2")) === undefined &&
    (await h.bridge.inbound("!cancel")) === undefined &&
    (await h.bridge.inbound("and then?")) === undefined;
  checks["nothing_is_tracked_and_no_verdict_seen"] = h.bridge.openCount === 0 && h.bridge.lastVerdict === "none yet";

  h.rpiv.open("T1", [library]);
  await tick();
  h.rpiv.close("T1");
  await tick();
  checks["inbound_falls_through_again_after_close"] = (await h.bridge.inbound("Canary")) === undefined;
}

// --- 1. a prompt posts one embed per question, the mirror is upgraded exactly once ----------
{
  const h = harness();
  h.rpiv.open("T1", twoQuestions);
  await tick();
  checks["prompt_posts_one_embed_per_question"] = h.rest.sent.length === 2;
  checks["progress_is_marked"] =
    String(h.rest.sent[0].embeds[0].title).includes("1/2") === true && String(h.rest.sent[1].embeds[0].title).includes("2/2") === true;
  checks["question_and_options_are_rendered"] =
    body(h.rest.sent[0]).includes("Which library should we use") === true && body(h.rest.sent[0]).includes("1. date-fns (Recommended) — Tree-shakeable, modular") === true;
  checks["a_preview_flag_is_shown_as_a_hint"] = body(h.rest.sent[0]).includes("has preview") === true;
  checks["option_buttons_carry_the_rpiv_prefix_and_tag"] = buttons(h.rest.sent[0]).every((id) => id.startsWith("rpiv:abcd:T1:")) === true;
  checks["send_and_cancel_live_on_the_last_question"] = labels(h.rest.sent[1]).at(-2) === "Send" && labels(h.rest.sent[1]).at(-1) === "Cancel";
  checks["the_first_question_carries_no_send"] = labels(h.rest.sent[0]).includes("Send") === false;
}
{
  const h = harness();
  h.bridge.handMirror("T1", "m0");
  h.rpiv.open("T1", twoQuestions);
  await tick();
  checks["the_mirror_is_edited_into_the_live_first_question"] =
    h.rest.edited.length === 1 && h.rest.edited[0].id === "m0" && body(h.rest.edited[0].payload).includes("Which library should we use") === true;
  checks["only_the_remaining_questions_post_fresh"] = h.rest.sent.length === 1;
}

// --- 2. one all-or-nothing payload, every question in it ------------------------------------
{
  const h = harness();
  h.rpiv.open("T1", [library]);
  await tick();
  const verdict = await h.bridge.handle(click(buttons(h.rest.sent[0])[1]!, "m1"));
  checks["a_single_question_answers_on_click"] = verdict?.kind === "answered";
  checks["one_payload_carries_the_one_option"] =
    h.rpiv.taken.length === 1 &&
    JSON.stringify(h.rpiv.taken[0]) === JSON.stringify({ toolCallId: "T1", requestId: "m1", answers: [{ questionIndex: 0, optionIndexes: [1] }] });
  await tick();
  checks["the_outcome_is_written_and_disabled"] =
    body(last(h.rest.edited)).includes("Answered from Discord") === true && enabled(last(h.rest.edited)) === false;
  checks["the_verdict_reaches_the_status_line"] = h.bridge.lastVerdict === "ok";
  checks["a_second_click_is_refused_out_loud"] = (await h.bridge.handle(click(buttons(h.rest.sent[0])[0]!, "m1"))).kind === "refused";
}
{
  const h = harness();
  h.rpiv.open("T1", twoQuestions);
  await tick();
  const first = await h.bridge.handle(click(buttons(h.rest.sent[0])[0]!, "m1"));
  checks["a_click_on_a_multi_question_fills_pending_without_answering"] = first?.kind === "toggled" && h.rpiv.taken.length === 0;
  const incomplete = await h.bridge.handle(click(buttons(h.rest.sent[1]).at(-2)!, "m2"));
  checks["an_incomplete_send_is_refused_naming_the_question"] =
    incomplete?.kind === "refused" && incomplete.note?.includes("Question 2 is still unanswered") === true && h.rpiv.taken.length === 0;
  const second = await h.bridge.handle(click(buttons(h.rest.sent[1])[0]!, "m2"));
  checks["a_complete_set_still_needs_the_send_button"] = second?.kind === "toggled" && h.rpiv.taken.length === 0;
  const send = await h.bridge.handle(click(buttons(h.rest.sent[1]).at(-2)!, "m2"));
  checks["a_complete_send_emits_one_payload_with_every_question_index"] =
    send?.kind === "answered" &&
    h.rpiv.taken.length === 1 &&
    JSON.stringify(h.rpiv.taken[0]?.answers?.map((a) => a.questionIndex)) === JSON.stringify([0, 1]) &&
    JSON.stringify(h.rpiv.taken[0]?.answers?.[1]?.optionIndexes) === JSON.stringify([0]);
  checks["the_request_id_is_the_clicked_message"] = h.rpiv.taken[0]?.requestId === "m2";
}
{
  // Re-answering a question overwrites its pending entry until submit.
  const h = harness();
  h.rpiv.open("T1", twoQuestions);
  await tick();
  await h.bridge.handle(click(buttons(h.rest.sent[0])[0]!, "m1"));
  await h.bridge.handle(click(buttons(h.rest.sent[0])[1]!, "m1"));
  await h.bridge.handle(click(buttons(h.rest.sent[1])[0]!, "m2"));
  const send = await h.bridge.handle(click(buttons(h.rest.sent[1]).at(-2)!, "m2"));
  checks["re_answering_overwrites_the_pending_entry"] =
    send?.kind === "answered" && JSON.stringify(h.rpiv.taken[0]?.answers?.[0]?.optionIndexes) === JSON.stringify([1]);
}

// --- 3. text replies on a single-select question --------------------------------------------
{
  const h = harness();
  h.rpiv.open("T1", [library]);
  await tick();
  const custom = await h.bridge.inbound("use the stdlib Intl API");
  checks["text_is_a_custom_answer"] = custom?.kind === "answered" && JSON.stringify(h.rpiv.taken[0]?.answers) === JSON.stringify([{ questionIndex: 0, text: "use the stdlib Intl API" }]);
  checks["a_text_answer_carries_no_request_id"] = h.rpiv.taken[0]?.requestId === undefined;
}
{
  const h = harness();
  h.rpiv.open("T1", [library]);
  await tick();
  const misread = await h.bridge.inbound("9");
  checks["an_out_of_range_number_is_refused_with_the_option_list"] =
    misread?.kind === "refused" && misread.note?.includes("There is no option 9 here") === true && misread.note?.includes("1. date-fns (Recommended)") === true && h.rpiv.taken.length === 0;
  checks["a_blank_reply_is_refused"] = (await h.bridge.inbound("   "))?.kind === "refused";
  checks["a_number_picks_that_option"] = (await h.bridge.inbound("2")).kind === "answered" && JSON.stringify(h.rpiv.taken[0]?.answers) === JSON.stringify([{ questionIndex: 0, optionIndexes: [1] }]);
}

// --- 4. multi-select: taps accumulate, Send submits, and `1,3` works --------------------------
{
  const h = harness();
  h.rpiv.open("T1", [features]);
  await tick();
  const ids = buttons(h.rest.sent[0]);
  checks["multi_select_has_option_buttons_and_send"] = ids.length === 4 && labels(h.rest.sent[0]).at(-2) === "Send";
  const first = await h.bridge.handle(click(ids[0]!, "m1"));
  await tick();
  checks["a_tap_marks_the_option"] = first?.kind === "toggled" && body(last(h.rest.edited)).includes("✅ 1. Caching") === true && enabled(last(h.rest.edited)) === true;
  checks["a_tap_submits_nothing"] = h.rpiv.taken.length === 0;
  const second = await h.bridge.handle(click(ids[1]!, "m1"));
  await tick();
  checks["a_second_tap_adds"] = second?.kind === "toggled" && body(last(h.rest.edited)).includes("✅ 2. Retries") === true;
  const untap = await h.bridge.handle(click(ids[1]!, "m1"));
  await tick();
  checks["tapping_again_untaps"] = untap?.kind === "toggled" && body(last(h.rest.edited)).includes("✅ 2. Retries") === false;
  const untapAll = await h.bridge.handle(click(ids[0]!, "m1"));
  await tick();
  checks["untapping_every_option_leaves_the_question_unanswered"] = untapAll?.kind === "toggled" && h.rpiv.taken.length === 0;
  const emptySend = await h.bridge.handle(click(ids[2]!, "m1"));
  checks["a_send_with_nothing_picked_is_refused_before_rpiv_sees_it"] =
    emptySend?.kind === "refused" && emptySend.note?.includes("Question 1 is still unanswered") === true && h.rpiv.taken.length === 0;
  const reTap = await h.bridge.handle(click(ids[0]!, "m1"));
  checks["the_question_can_be_answered_again_afterwards"] = reTap?.kind === "toggled";
  const send = await h.bridge.handle(click(ids[2]!, "m1"));
  checks["send_submits_the_tapped_options"] = send?.kind === "answered" && JSON.stringify(h.rpiv.taken[0]?.answers) === JSON.stringify([{ questionIndex: 0, optionIndexes: [0] }]);
}
{
  const h = harness();
  h.rpiv.open("T1", [features]);
  await tick();
  const tapped = await h.bridge.inbound("1,2");
  checks["a_comma_reply_picks_several"] = tapped?.kind === "toggled" && h.rpiv.taken.length === 0;
  const send = await h.bridge.handle(click(buttons(h.rest.sent[0]).at(-2)!, "m1"));
  checks["the_send_button_submits_what_was_picked"] =
    send?.kind === "answered" && JSON.stringify(h.rpiv.taken[0]?.answers) === JSON.stringify([{ questionIndex: 0, optionIndexes: [0, 1] }]);
}
{
  // Addressed answers, in every form the grammar accepts, reach their own question.
  for (const [label, first, second] of [
    ["q_form", "q1 use the stdlib Intl API", "q2 Caching"],
    ["colon", "1: use the stdlib Intl API", "2: Caching"],
    ["dot", "1. use the stdlib Intl API", "2. Caching"],
    ["spaced", "1 use the stdlib Intl API", "2 Caching"],
  ] as const) {
    const h = harness();
    h.rpiv.open("T1", twoQuestions);
    await tick();
    await h.bridge.inbound(first);
    await h.bridge.inbound(second);
    const send = await h.bridge.handle(click(buttons(h.rest.sent[1]).at(-2)!, "m2"));
    checks[`addressed_answers_${label}_reach_their_questions`] =
      send?.kind === "answered" &&
      JSON.stringify(h.rpiv.taken[0]?.answers) === JSON.stringify([
        { questionIndex: 0, text: "use the stdlib Intl API" },
        { questionIndex: 1, text: "Caching" },
      ]);
  }
}

// --- 5. verdicts: ok, not_found, invalid_answer, unsupported_host -----------------------------
{
  const h = harness();
  h.rpiv.open("T1", [library]);
  await tick();
  h.rpiv.setVerdict(() => ({ ok: false, code: "not_found", reason: "no open questionnaire for tool call T1" }));
  const verdict = await h.bridge.handle(click(buttons(h.rest.sent[0])[0]!, "m1"));
  await tick();
  checks["a_not_found_verdict_is_benign_not_alarming"] =
    verdict?.kind === "refused" &&
    verdict.note?.includes("terminal answered first") === true &&
    body(last(h.rest.edited)).includes("Answered away from Discord") === true &&
    enabled(last(h.rest.edited)) === false;
  checks["a_not_found_verdict_is_not_logged_as_a_problem"] = h.notes.some((n) => n.startsWith("warn")) === false;
}
{
  const h = harness();
  h.rpiv.open("T1", twoQuestions);
  await tick();
  await h.bridge.handle(click(buttons(h.rest.sent[0])[0]!, "m1"));
  await h.bridge.handle(click(buttons(h.rest.sent[1])[0]!, "m2"));
  h.rpiv.setVerdict(() => ({ ok: false, code: "invalid_answer", reason: "question 1: option index 5 out of range (0..1)" }));
  const send = await h.bridge.handle(click(buttons(h.rest.sent[1]).at(-2)!, "m2"));
  await tick();
  checks["an_invalid_answer_is_a_visible_refusal"] =
    send?.kind === "refused" && send.note?.includes("invalid_answer") === true && send.note?.includes("still live") === true;
  checks["a_refused_answer_leaves_the_embeds_live_with_a_note"] =
    enabled(last(h.rest.edited)) === true && body(last(h.rest.edited)).includes("last answer refused") === true && body(last(h.rest.edited)).includes("out of range") === true;
  h.rpiv.setVerdict(undefined);
  const retry = await h.bridge.handle(click(buttons(h.rest.sent[1]).at(-2)!, "m2"));
  checks["a_refused_answer_can_be_retried"] = retry?.kind === "answered" && h.rpiv.taken.length === 2;
}
{
  const h = harness();
  h.rpiv.open("T1", [library]);
  await tick();
  h.rpiv.setVerdict(() => ({ ok: false, code: "unsupported_host", reason: "this host shows the questions in its own dialogs" }));
  const verdict = await h.bridge.handle(click(buttons(h.rest.sent[0])[0]!, "m1"));
  await tick();
  checks["unsupported_host_switches_the_questionnaire_to_read_only"] =
    verdict?.kind === "refused" &&
    verdict.note?.includes("read-only") === true &&
    (last(h.rest.edited).components ?? []).length === 0 &&
    body(last(h.rest.edited)).includes("read-only") === true;
  checks["unsupported_host_is_logged_once"] = h.notes.filter((n) => n.includes("read-only")).length === 1;
  checks["a_read_only_questionnaire_refuses_clicks"] = (await h.bridge.handle(click(buttons(h.rest.sent[0])[0]!, "m1"))).kind === "refused";
  checks["a_read_only_questionnaire_lets_text_fall_through"] = (await h.bridge.inbound("Canary")) === undefined;
}

// --- 6. the universal close, and the close that never arrives ---------------------------------
{
  const h = harness();
  h.rpiv.open("T1", twoQuestions);
  await tick();
  h.rpiv.close("T1");
  await tick();
  checks["a_close_with_no_verdict_writes_a_close_outcome"] =
    body(last(h.rest.edited)).includes("Closed away from Discord") === true && enabled(last(h.rest.edited)) === false && h.bridge.openCount === 0;
}
{
  const h = harness();
  h.rpiv.open("T1", [library]);
  await tick();
  await h.bridge.handle(click(buttons(h.rest.sent[0])[0]!, "m1"));
  await tick();
  const editsBeforeClose = h.rest.edited.length;
  h.rpiv.close("T1");
  await tick();
  checks["a_close_keeps_the_outcome_a_verdict_already_wrote"] = h.rest.edited.length === editsBeforeClose && body(last(h.rest.edited)).includes("Answered from Discord") === true;
}
{
  const h = harness();
  h.bus.emit(BLOCKED, { active: false, toolCallId: "never-seen" });
  h.bus.emit(PROMPT, { questions: twoQuestions });
  await tick();
  checks["a_close_for_an_unknown_questionnaire_is_tolerated"] = h.bridge.openCount === 0;
  checks["a_prompt_without_a_tool_call_id_is_dropped"] = h.rest.sent.length === 0 && h.notes.some((n) => n.includes("no tool call id")) === true;
  h.rpiv.open("T1", [library]);
  await tick();
  h.bus.emit(PROMPT, { toolCallId: "T1", questions: twoQuestions });
  await tick();
  checks["a_duplicate_prompt_is_ignored"] = h.bridge.openCount === 1 && h.rest.sent.length === 1;
}

// --- 8. commands that are not answers stay the channel's --------------------------------------
{
  const h = harness();
  h.rpiv.open("T1", [library]);
  await tick();
  checks["stop_and_status_are_not_answers"] = (await h.bridge.inbound("!stop")) === undefined && (await h.bridge.inbound("!status")) === undefined;
  checks["another_extensions_command_is_not_an_answer"] = (await h.bridge.inbound("!deploy to production")) === undefined;
  checks["none_of_those_answered_anything"] = h.rpiv.taken.length === 0;
  const chat = await h.bridge.inbound("!chat ship it now");
  checks["chat_reaches_the_agent_instead"] = chat?.kind === "chat" && chat.text === "ship it now" && h.rpiv.taken.length === 0;
  checks["chat_needs_text_to_send"] = (await h.bridge.inbound("!chat")).kind === "refused";
}
{
  const h = harness();
  h.rpiv.open("T1", [library]);
  await tick();
  const verdict = await h.bridge.inbound("!cancel");
  checks["cancel_declines_like_escape"] =
    verdict?.kind === "answered" &&
    verdict.note?.includes("Escape") === true &&
    JSON.stringify(h.rpiv.taken[0]) === JSON.stringify({ toolCallId: "T1", cancel: true });
  await tick();
  checks["the_decline_is_shown_as_declined"] = body(last(h.rest.edited)).includes("Declined from Discord") === true;
}
{
  const h = harness();
  h.rpiv.open("T1", [library]);
  h.rpiv.open("T2", [notify]);
  await tick();
  checks["cancel_with_two_questionnaires_open_is_refused"] = (await h.bridge.inbound("!cancel"))?.kind === "refused" && h.rpiv.taken.length === 0;
}

// --- 9. stale and foreign clicks ---------------------------------------------------------------
{
  const h = harness();
  h.rpiv.open("T1", [library]);
  await tick();
  const id = buttons(h.rest.sent[0])[0]!;
  checks["a_foreign_tag_is_not_ours"] = (await h.bridge.handle(click("rpiv:zzzz:T1:0", "m1"))).kind === "unknown";
  checks["an_approval_button_is_not_ours"] = (await h.bridge.handle(click("pi:approve:abcd:ff00aa", "m1"))).kind === "unknown";
  checks["a_fork_prompt_button_is_not_ours"] = (await h.bridge.handle(click("ask:abcd:1:0", "m1"))).kind === "unknown";
  checks["an_unknown_tool_call_id_is_not_ours"] = (await h.bridge.handle(click("rpiv:abcd:nomatch:0", "m1"))).kind === "unknown";
  checks["a_click_without_a_message_id_is_refused_not_guessed"] = (await h.bridge.handle(click(id))).kind === "refused";
}
{
  const h = harness();
  const broker = new ApprovalBroker(h.rest.api, cfg, "abcd", () => "chan1", () => {});
  const route = createInteractionRouter({ rest: h.rest.api, broker, rpiv: h.bridge, userId: "owner", log: () => {} });
  h.rpiv.open("T1", [library]);
  await tick();
  const id = buttons(h.rest.sent[0])[0]!;

  const stranger = await route(click(id, "m1", { member: { user: { id: "someone-else" } } }));
  checks["a_strangers_click_answers_nothing"] = stranger.code === "wrong-user" && h.rpiv.taken.length === 0 && h.rest.followups[0]?.flags === EPHEMERAL;
  const answered = await route(click(id, "m1"));
  // The router acks before it checks identity, so the stranger's click was acked too.
  checks["an_rpiv_click_is_acked_then_answers"] = answered.code === "answered" && h.rest.acked.length === 2 && h.rpiv.taken.length === 1;
  const again = await route(click(id, "m1"));
  checks["a_second_click_is_refused_out_loud"] = again.code === "refused" && h.rest.followups.at(-1)?.content.includes("already answered") === true;
  const stale = await route(click("rpiv:abcd:gone:0", "m1"));
  checks["an_unknown_tool_call_id_gets_the_stale_text"] = stale.code === "stale" && h.rest.followups.at(-1)?.content.includes("already answered") === true;
}

// --- 10. too many options for buttons, and clashing question numbers ----------------------------
{
  const h = harness();
  const many: Question = {
    question: "Which of these?",
    header: "Many",
    multiSelect: false,
    options: Array.from({ length: 26 }, (_unused, i) => ({ label: `opt ${i + 1}`, description: "", hasPreview: false })),
  };
  h.rpiv.open("T1", [many]);
  await tick();
  checks["beyond_five_rows_of_options_the_buttons_are_dropped"] = buttons(h.rest.sent[0]).length === 2 && labels(h.rest.sent[0]).join(",") === "Send,Cancel";
  checks["a_numbered_reply_still_works_without_option_buttons"] =
    (await h.bridge.inbound("26"))?.kind === "answered" && JSON.stringify(h.rpiv.taken[0]?.answers) === JSON.stringify([{ questionIndex: 0, optionIndexes: [25] }]);
}
{
  const h = harness();
  h.rpiv.open("T1", [library]);
  h.rpiv.open("T2", [notify]);
  await tick();
  const bare = await h.bridge.inbound("Canary");
  checks["two_questionnaires_refuse_an_unaddressed_answer"] =
    bare?.kind === "refused" && bare.note?.includes("More than one question") === true && bare.note?.includes("Which library") === true && bare.note?.includes("Who is notified?") === true && h.rpiv.taken.length === 0;
  const clashing = await h.bridge.inbound("q1 date-fns (Recommended)");
  checks["an_address_that_fits_both_is_refused_with_a_listing"] =
    clashing?.kind === "refused" && clashing.note?.includes("a question 1") === true && clashing.note?.includes("Who is notified?") === true && h.rpiv.taken.length === 0;
  checks["the_buttons_still_work"] = (await h.bridge.handle(click(buttons(h.rest.sent[0])[0]!, "m1"))).kind === "answered" && h.rpiv.taken.length === 1;
}

// --- 11. nothing this bridge does may break rpiv's emit -----------------------------------------
{
  const h = harness();
  h.bus.on(PROMPT, () => {
    throw new Error("boom");
  });
  h.rpiv.open("T1", [library]);
  await tick();
  checks["a_throwing_listener_does_not_break_the_prompt"] = h.bridge.openCount === 1 && h.rest.sent.length === 1;
}
{
  // A Discord failure is logged, not thrown: the question stays tracked, the answer is still
  // offered, and the next event retries the write.
  const h = harness(fakeRest({ sendFails: true, editFails: true }));
  h.rpiv.open("T1", [library]);
  await tick();
  const verdict = await h.bridge.inbound("2");
  checks["a_discord_failure_is_logged_not_thrown"] =
    h.notes.some((n) => n.startsWith("warn") && n.includes("could not post a question embed")) === true &&
    h.bridge.openCount === 1 &&
    verdict?.kind === "answered" &&
    h.rpiv.taken.length === 1;
}
{
  // A bus with no answer channel: rpiv never answers, and the bridge must say so instead of
  // assuming the answer landed.
  const bus = fakeBus();
  const rest = fakeRest();
  const notes: string[] = [];
  const bridge = new RpivBridge({ rest: rest.api, tag: "abcd", channel: () => "chan1", events: bus, log: (m: string, w?: boolean) => notes.push(`${w ? "warn" : "info"}: ${m}`), footer: () => "footer" });
  bus.emit(PROMPT, { toolCallId: "T1", questions: [library] });
  await tick();
  const verdict = await bridge.inbound("2");
  checks["a_missing_verdict_is_refused_not_assumed"] = verdict?.kind === "refused" && verdict.note?.includes("no verdict") === true;
}
{
  // close(): unsubscribe everything and clear state; posted embeds keep their last state.
  const h = harness();
  h.rpiv.open("T1", [library]);
  await tick();
  h.bridge.close();
  h.bus.emit(PROMPT, { toolCallId: "T2", questions: twoQuestions });
  await tick();
  checks["close_unsubscribes_and_clears"] = h.bridge.openCount === 0 && h.rest.sent.length === 1;
  checks["close_makes_inbound_fall_through"] = (await h.bridge.inbound("Canary")) === undefined;
}

// --- defensive: a tool-call id long enough to overflow Discord's custom_id limit ---------------
{
  const h = harness();
  const longId = "x".repeat(120);
  h.rpiv.open(longId, [library]);
  await tick();
  const ids = buttons(h.rest.sent[0]);
  checks["an_overflowing_tool_call_id_gets_a_short_button_key"] = ids.length === 4 && ids.every((id) => id.length <= 100) === true && ids.every((id) => id.startsWith("rpiv:abcd:h")) === true;
  const verdict = await h.bridge.handle(click(ids[0]!, "m1"));
  checks["a_short_key_maps_back_to_the_questionnaire"] = verdict?.kind === "answered" && h.rpiv.taken[0]?.toolCallId === longId;
}

for (const [name, ok] of Object.entries(checks)) console.log(`${ok ? "ok  " : "FAIL"} ${name}`);
const passed = Object.values(checks).every(Boolean);
console.log(passed ? "RPV BRIDGE OK" : "RPV BRIDGE FAILED");
process.exit(passed ? 0 : 1);
