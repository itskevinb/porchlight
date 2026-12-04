import { useEffect, useRef, useState, type FormEvent } from "react";
import { ask, searchMoments, type AskAnswer } from "../api";
import { Icon } from "../components/Icon";
import { MomentCard } from "../components/MomentCard";
import { dayLabel } from "../format";
import { registerReset } from "../reset";

const EXAMPLES = ["Did a package come today?", "When did the dogs last go out back?", "Was anyone at the front door this afternoon?"];
// Without Claude (no API key on this install) Ask is search by appearance, which runs on this machine.
const LOOK_EXAMPLES = ["person carrying a box", "white pickup truck", "dog on the deck"];

type State =
  | { kind: "idle" }
  | { kind: "asking"; question: string }
  | { kind: "answer"; question: string; result: AskAnswer; local?: boolean }
  | { kind: "error"; question: string; message: string };

let claudeKnown: boolean | null = null;
let claudeAsked: Promise<boolean> | null = null;
/** Whether this install has Claude (else Ask is search by appearance). Asked once; a failed ask counts as yes. */
const claudeOn = () =>
  (claudeAsked ??= fetch("/api/features")
    .then((r) => (r.ok ? (r.json() as Promise<{ claude: boolean }>) : { claude: true }))
    .then((f) => (claudeKnown = f.claude), () => ((claudeAsked = null), true)));

// The last answer survives leaving the page (open a moment, come back), even when it lands after leaving (WEB-26).
let last: State = { kind: "idle" };
let generation = 0; // an answer asked before a sign-out never becomes the next person's last answer
registerReset(() => {
  last = { kind: "idle" };
  claudeKnown = null;
  claudeAsked = null;
  generation++;
});

export function AskPage() {
  const [state, setState] = useState<State>(last);
  const [text, setText] = useState(state.kind === "idle" ? "" : state.question);
  const input = useRef<HTMLInputElement>(null);
  const [claude, setClaude] = useState<boolean | null>(claudeKnown);
  useEffect(() => {
    claudeOn().then(setClaude);
  }, []);

  useEffect(() => {
    last = state.kind === "asking" ? last : state;
  }, [state]);

  useEffect(() => {
    if (state.kind === "idle") input.current?.focus();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  async function submit(q: string) {
    const question = q.trim();
    if (question.length < 3 || state.kind === "asking") return;
    setText(question);
    input.current?.blur();
    setState({ kind: "asking", question });
    const g = generation;
    const done = (s: State) => {
      if (g === generation) last = s;
      setState(s);
    };
    try {
      // asked before /api/features answered: wait for it (an install without Claude took the Claude path and failed)
      if ((claude ?? (await claudeOn())) === false) {
        const moments = await searchMoments(question);
        const answer = moments.length ? "Closest matches by appearance:" : "Nothing in the last week looks like that.";
        done({ kind: "answer", question, local: true, result: { answer, moments: moments.slice(0, 12), considered: moments.length, since: Date.now() / 1000 - 7 * 86400 } });
        return;
      }
      done({ kind: "answer", question, result: await ask(question) });
    } catch (err) {
      done({ kind: "error", question, message: err instanceof Error ? err.message : String(err) });
    }
  }

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    void submit(text);
  };

  return (
    <div className="page">
      <header className="moments-header">
        <h1>Ask</h1>
        <form className="ask-box ask-form" onSubmit={onSubmit} role="search">
          <Icon name="ask" size={20} color="var(--info)" />
          <input
            ref={input}
            type="search"
            enterKeyHint="search"
            maxLength={300}
            placeholder={claude === false ? "Describe what you're looking for" : "Ask about anything the cameras saw"}
            aria-label="Question"
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
          <button type="submit" className="ask-send" disabled={text.trim().length < 3 || state.kind === "asking"} aria-label="Ask">
            <Icon name="search" size={18} />
          </button>
        </form>
      </header>

      {state.kind === "idle" && (
        <section className="ask-examples" aria-label="Examples">
          {(claude === false ? LOOK_EXAMPLES : EXAMPLES).map((q) => (
            <button key={q} type="button" className="filter" onClick={() => void submit(q)}>
              {q}
            </button>
          ))}
          {claude === false ? (
            <p className="hint">
              Search by appearance runs on this machine. Answers in words ("did a package come today?") use Claude with your own
              Anthropic API key: an admin adds it in Settings → This install.
            </p>
          ) : (
            <p className="hint">Claude reads the last week of moments (times, cameras, what was seen) and answers. No video leaves the house.</p>
          )}
        </section>
      )}

      {state.kind === "asking" && (
        <section className="answer thinking" aria-live="polite">
          <span className="dots" aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
          {claude === false ? "Looking through the week's close-ups…" : "Reading the week's moments…"}
        </section>
      )}

      {state.kind === "error" && (
        <section className="answer error" aria-live="polite">
          <p>Couldn't answer: {state.message}</p>
          <button type="button" className="ghost-button" onClick={() => void submit(state.question)}>
            Try again
          </button>
        </section>
      )}

      {state.kind === "answer" && (
        <>
          <section className="answer" aria-live="polite">
            <p>{state.result.answer}</p>
            {state.local ? (
              <span className="muted small">Search by appearance on this machine. For answers in words, add a Claude API key in Settings → This install.</span>
            ) : (
              <span className="muted small">
                From {state.result.considered} moments since {dayLabel(state.result.since).replace(/^(Today|Yesterday)$/, (d) => d.toLowerCase())}
              </span>
            )}
          </section>
          {state.result.moments.length > 0 && (
            <section className="moment-list" aria-label="Moments behind the answer">
              {state.result.moments.map((m) => (
                <MomentCard key={m.id} m={m} withDay />
              ))}
            </section>
          )}
        </>
      )}
    </div>
  );
}
