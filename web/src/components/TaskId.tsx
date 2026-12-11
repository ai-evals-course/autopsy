/** Split a tau2 task id into a short lead and the issue names that follow it. */

export function parseTaskId(taskId: string): { lead: string; issues: string[] } {
  const match = /^([^:]+):\[([^\]]+)\](.*)$/.exec(taskId);
  if (!match) return { lead: taskId, issues: [] };
  let rest = match[3];
  let persona = "";
  const personaMatch = /\[PERSONA:([^\]]*)\]\s*$/.exec(rest);
  if (personaMatch) {
    if (personaMatch[1] && personaMatch[1] !== "None") persona = personaMatch[1];
    rest = rest.slice(0, personaMatch.index);
  }
  const words = (s: string) => s.replaceAll("_", " ");
  const lead = [match[1], words(match[2]), persona].filter(Boolean).join(" · ");
  const issues = rest
    .split("|")
    .map((s) => words(s.trim()))
    .filter(Boolean);
  return { lead, issues };
}

export function TaskId({ taskId, variant = "chips" }: { taskId: string; variant?: "chips" | "text" }) {
  const { lead, issues } = parseTaskId(taskId);
  if (issues.length === 0) {
    return (
      <span className="mono muted" style={{ overflowWrap: "anywhere" }}>
        {lead}
      </span>
    );
  }
  if (variant === "text") {
    return (
      <span className="mono muted" style={{ whiteSpace: "normal", overflowWrap: "anywhere" }}>
        {lead} · {issues.join(" · ")}
      </span>
    );
  }
  return (
    <span className="chip-row" style={{ minWidth: 0, maxWidth: "100%" }}>
      <span className="mono muted" style={{ fontSize: 12, lineHeight: "22px" }}>
        {lead}
      </span>
      {issues.map((issue, i) => (
        <span key={`${issue}-${i}`} className="chip chip-static">
          {issue}
        </span>
      ))}
    </span>
  );
}
