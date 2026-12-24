import { useEffect, useState } from "react";
import { api } from "../api";

export function useProvider() {
  const [provider, set] = useState(sessionStorage.getItem("autopsy:provider") || "manual");
  const [available, setAvailable] = useState<string[]>([]);
  useEffect(() => {
    void api
      .agentStatus()
      .then((s) =>
        setAvailable([...(s.codex_cli_available ? ["codex"] : []), ...(s.claude_cli_available ? ["claude"] : [])]),
      )
      .catch(() => setAvailable([]));
  }, []);
  const select = (value: string) => {
    sessionStorage.setItem("autopsy:provider", value);
    set(value);
  };
  return { provider, select, available, enabled: available.includes(provider) };
}

export function Provider({ agent, disabled = false }: { agent: ReturnType<typeof useProvider>; disabled?: boolean }) {
  return (
    <select
      aria-label="Orchestrator"
      disabled={disabled}
      value={agent.provider}
      onChange={(e) => agent.select(e.target.value)}
    >
      <option value="manual">Manual</option>
      <option value="codex">Codex · ChatGPT</option>
      <option value="claude">Claude Code</option>
    </select>
  );
}

export function ProviderHint({ agent }: { agent: ReturnType<typeof useProvider> }) {
  if (agent.provider === "manual")
    return <>Review locally without an agent. Choose an assistant above for optional suggestions.</>;
  if (!agent.enabled)
    return (
      <>
        Install {agent.provider === "codex" ? "Codex CLI and run codex login with ChatGPT" : "Claude Code and sign in"}{" "}
        on the Autopsy host. Reload after installation.
      </>
    );
  return (
    <>
      Your local CLI can share notes and trace content with{" "}
      {agent.provider === "codex" ? "OpenAI using your ChatGPT plan" : "Anthropic"}. Suggestions are drafts.
    </>
  );
}
