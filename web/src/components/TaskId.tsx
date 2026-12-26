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

export function TaskId({ taskId, variant = "text" }: { taskId: string; variant?: "chips" | "text" }) {
  const { leadParts, issues } = parseTaskId(taskId);
  if (issues.length === 0) {
    return (
      <span className="mono muted task-part">
        {leadParts[0]}
      </span>
    );
  }
  const className = variant === "chips" ? "muted task-id-list" : "muted task-id-list";
  return (
    <span className={className} style={{ fontSize: 12.5, lineHeight: 1.5 }}>
      {leadParts.map((part, i) => (
        <span key={`lead-${i}`} className="task-part" style={{ color: "var(--ink-strong)", fontWeight: 500 }}>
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
