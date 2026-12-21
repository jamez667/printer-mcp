// Safety rules shared by every front end.

export interface Violation {
  line: number;
  text: string;
  reason: string;
}

/**
 * Finds G-code that would use a tool outside `allowed`. Checks T<n>,
 * SELECT_TOOL T=<n>, M104/M109/SET_TOOL_TEMPERATURE T<n>, and T<n> macros.
 * Comments are ignored.
 */
export function toolViolations(gcode: string, allowed: number[], max = 20): Violation[] {
  const out: Violation[] = [];
  const lines = gcode.split(/\r?\n/);
  for (let i = 0; i < lines.length && out.length < max; i++) {
    const code = lines[i].replace(/;.*$/, '').trim();
    if (!code) continue;
    const tools: number[] = [];
    let m = /^T(\d+)\b/i.exec(code);
    if (m) tools.push(+m[1]);
    m = /^(?:SELECT_TOOL|SET_TOOL_TEMPERATURE|ASSIGN_TOOL|SET_ACTIVE_TOOL)\b.*\b(?:T|TOOL)=(\d+)/i.exec(code);
    if (m) tools.push(+m[1]);
    m = /^M10[49]\b.*\sT(\d+)/i.exec(code);
    if (m) tools.push(+m[1]);
    for (const t of tools) {
      if (!allowed.includes(t)) out.push({ line: i + 1, text: code, reason: `uses T${t}; allowed: ${allowed.map((a) => 'T' + a).join(',')}` });
    }
  }
  return out;
}

export function assertTools(gcode: string, allowed: number[]) {
  const v = toolViolations(gcode, allowed);
  if (v.length) {
    const list = v.map((x) => `  line ${x.line}: ${x.text} (${x.reason})`).join('\n');
    throw new Error(`Refused: G-code uses tools this printer does not have.\n${list}`);
  }
}

/** Result for a guarded action called without confirm: true. */
export function preview(action: string, details: Record<string, unknown>) {
  return {
    confirmed: false,
    action,
    ...details,
    note: 'Nothing was done. Ask the user, then call again with confirm: true.',
  };
}
