// Pi extension: registers the same printer tools as the MCP server.
// Install: add this repo to ~/.pi/agent/settings.json "packages" (local path).
import { Type } from 'typebox';
import { loadConfig } from './core/config.ts';
import { buildTools, createContext, callTool } from './core/tools.ts';

export default function printerExtension(pi: any) {
  const ctx = createContext(loadConfig());
  const tools = buildTools(ctx);
  for (const t of tools) {
    pi.registerTool({
      name: t.name,
      label: t.name.replace(/^printer_/, 'Printer ').replace(/_/g, ' '),
      description: t.free
        ? t.description
        : `${t.description} Ask the user before passing confirm: true.`,
      parameters: Type.Unsafe(t.inputSchema),
      async execute(_id: string, params: Record<string, any>) {
        try {
          const r = await callTool(tools, t.name, params);
          const content: any[] = [];
          if (r.data !== undefined)
            content.push({ type: 'text', text: typeof r.data === 'string' ? r.data : JSON.stringify(r.data, null, 1) });
          for (const img of r.images ?? []) content.push({ type: 'image', data: img.data.toString('base64'), mimeType: img.mimeType });
          return { content: content.length ? content : [{ type: 'text', text: 'ok' }], details: undefined };
        } catch (e: any) {
          return { content: [{ type: 'text', text: `Error: ${e?.message ?? e}` }], details: undefined, isError: true };
        }
      },
    });
  }
}
