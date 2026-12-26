/** Split a tau2 task id into lead fields and the issue names that follow them. */

export function parseTaskId(taskId: string): { leadParts: string[]; lead: string; issues: string[] } {
  const match = /^([^:]+):\[([^\]]+)\](.*)$/.exec(taskId);
  if (!match) return { leadParts: [taskId], lead: taskId, issues: [] };
  let rest = match[3];
  let persona = "";
  const personaMatch = /\[PERSONA:([^\]]*)\]\s*$/.exec(rest);
  if (personaMatch) {
    if (personaMatch[1] && personaMatch[1] !== "None") persona = personaMatch[1];
    rest = rest.slice(0, personaMatch.index);
  }
  const words = (s: string) => s.replaceAll("_", " ");
  const leadParts = [match[1], words(match[2]), persona].filter(Boolean);
  const issues = rest
    .split("|")
    .map((s) => words(s.trim()))
    .filter(Boolean);
  return { leadParts, lead: leadParts.join(" "), issues };
}

export function TaskId({ taskId, variant = "chips" }: { taskId: string; variant?: "chips" | "text" }) {
  const { leadParts, issues } = parseTaskId(taskId);
  if (issues.length === 0) {
    return (
      <span className="mono muted task-part">
        {leadParts[0]}
      </span>
    );
  }
  if (variant === "text") {
    return (
      <span className="mono muted task-id-list">
        {leadParts.map((part, i) => (
          <span key={`lead-${i}`} className="task-part">
            {part}
          </span>
        ))}
        {issues.map((issue, i) => (
          <span key={`issue-${i}`} className="task-part">
            {issue}
          </span>
        ))}
      </span>
    );
  }
  return (
    <span className="chip-row" style={{ minWidth: 0, maxWidth: "100%", alignItems: "center" }}>
      <span className="mono muted task-id-list" style={{ fontSize: 12, lineHeight: "22px" }}>
        {leadParts.map((part, i) => (
          <span key={`lead-${i}`} className="task-part">
            {part}
          </span>
        ))}
      </span>
      {issues.map((issue, i) => (
        <span key={`${issue}-${i}`} className="chip chip-static">
          {issue}
        </span>
      ))}
    </span>
  );
}
