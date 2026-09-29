import { renderChangeset, type Changeset } from './changeset';
import { runCommand, type CommandOptions, type CommandResult } from './command';
import { projectTree, readFiles, writeFiles, type ReadRequest, type WriteRequest } from './files';
import { applyPatch, type PatchRequest } from './patch';
import { WorkspaceToolError, type WorkspacePolicy } from './paths';
import { renderSearch, searchFiles, type SearchRequest } from './search';

export { WorkspaceToolError, type WorkspacePolicy } from './paths';
export type { Changeset } from './changeset';

export const WORKSPACE_TOOL_NAMES = ['project_tree', 'search_files', 'read_files', 'write_files', 'apply_patch', 'run_command'] as const;
export type WorkspaceToolName = typeof WORKSPACE_TOOL_NAMES[number];

export type JsonSchema = Record<string, unknown>;

export type WorkspaceToolDefinition = {
  name: WorkspaceToolName;
  description: string;
  parameters: JsonSchema;
};

export type WorkspaceToolOutcome = {
  ok: boolean;
  text: string;
  code?: string;
  changeset?: Changeset;
  command?: CommandResult;
};

/** `files` is how many files a read or edit call addressed, for benchmark files-per-call statistics. */
export type WorkspaceToolEvent = { tool: WorkspaceToolName; ok: boolean; code?: string; durationMs: number; changedPaths: string[]; files?: number };

export type WorkspaceToolsOptions = {
  policy: WorkspacePolicy;
  command: Omit<CommandOptions, 'cwd' | 'signal'>;
  toolBudget: number;
  onEvent?: (event: WorkspaceToolEvent) => void;
};

export const WORKSPACE_TOOL_DEFINITIONS: WorkspaceToolDefinition[] = [
  {
    name: 'project_tree',
    description: 'List the workspace structure with file sizes. Call once to orient; dependency and build folders are omitted.',
    parameters: { type: 'object', properties: { path: { type: 'string', description: 'Optional subdirectory.' }, maxDepth: { type: 'integer', minimum: 1, maximum: 12 } }, additionalProperties: false },
  },
  {
    name: 'search_files',
    description: 'Search file contents for several queries in one call. Returns path:line: text for each query.',
    parameters: {
      type: 'object',
      properties: {
        queries: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 12 },
        regex: { type: 'boolean' },
        caseSensitive: { type: 'boolean' },
        paths: { type: 'array', items: { type: 'string' } },
        extensions: { type: 'array', items: { type: 'string' } },
        maxResults: { type: 'integer', minimum: 1, maximum: 200 },
      },
      required: ['queries'],
      additionalProperties: false,
    },
  },
  {
    name: 'read_files',
    description: 'Read several text files in one call, optionally by line range. Each result includes sha256 to pass as expectedSha256 when editing.',
    parameters: {
      type: 'object',
      properties: {
        files: {
          type: 'array',
          minItems: 1,
          maxItems: 20,
          items: { type: 'object', properties: { path: { type: 'string' }, startLine: { type: 'integer', minimum: 1 }, endLine: { type: 'integer', minimum: 1 } }, required: ['path'], additionalProperties: false },
        },
      },
      required: ['files'],
      additionalProperties: false,
    },
  },
  {
    name: 'write_files',
    description: 'Create or fully replace several files atomically in one call. Either every file is written or none is.',
    parameters: {
      type: 'object',
      properties: {
        files: {
          type: 'array',
          minItems: 1,
          maxItems: 40,
          items: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' }, expectedSha256: { type: 'string' } }, required: ['path', 'content'], additionalProperties: false },
        },
      },
      required: ['files'],
      additionalProperties: false,
    },
  },
  {
    name: 'apply_patch',
    description: 'Atomically apply targeted edits to several files. Each hunk replaces an exact oldText (copied verbatim from the latest read, unique in the file) with newText. Alternatively pass a unifiedDiff. Errors: STALE_FILE, NO_MATCH, AMBIGUOUS_MATCH, INVALID_PATCH, PATH_FORBIDDEN.',
    parameters: {
      type: 'object',
      properties: {
        files: {
          type: 'array',
          maxItems: 40,
          items: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              expectedSha256: { type: 'string' },
              delete: { type: 'boolean' },
              hunks: { type: 'array', items: { type: 'object', properties: { oldText: { type: 'string' }, newText: { type: 'string' } }, required: ['oldText', 'newText'], additionalProperties: false } },
            },
            required: ['path'],
            additionalProperties: false,
          },
        },
        unifiedDiff: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'run_command',
    description: 'Run one allowlisted check in the workspace, e.g. "npx tsc --noEmit", "npx prisma validate", "npx prisma generate", "npm run build". No shell syntax.',
    parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'], additionalProperties: false },
  },
];

export class WorkspaceTools {
  private remaining: number;
  private readonly changed = new Set<string>();
  readonly commands: CommandResult[] = [];

  constructor(private readonly options: WorkspaceToolsOptions) {
    this.remaining = options.toolBudget;
  }

  get changedPaths(): string[] {
    return [...this.changed].sort();
  }

  get budgetRemaining(): number {
    return this.remaining;
  }

  async execute(name: string, args: unknown, signal?: AbortSignal): Promise<WorkspaceToolOutcome> {
    const started = Date.now();
    const tool = name as WorkspaceToolName;
    let outcome: WorkspaceToolOutcome;
    try {
      if (!WORKSPACE_TOOL_NAMES.includes(tool)) throw new WorkspaceToolError('INVALID_ARGUMENT', `unknown tool ${name}`);
      if (this.remaining <= 0) throw new WorkspaceToolError('BUDGET_EXCEEDED', 'the tool budget for this task is exhausted; call complete_task with what you have');
      this.remaining -= 1;
      outcome = await this.dispatch(tool, (args && typeof args === 'object' ? args : {}) as Record<string, unknown>, signal);
    } catch (error) {
      if (!(error instanceof WorkspaceToolError)) throw error;
      outcome = { ok: false, code: error.code, text: JSON.stringify({ ok: false, code: error.code, message: error.message, ...error.details }) };
    }
    for (const file of outcome.changeset?.files ?? []) this.changed.add(file.path);
    const requested = args && typeof args === 'object' ? (args as { files?: unknown }).files : undefined;
    const files = tool === 'read_files' || tool === 'write_files' ? (Array.isArray(requested) ? requested.length : 0) : tool === 'apply_patch' ? outcome.changeset?.files.length ?? 0 : 0;
    this.options.onEvent?.({ tool, ok: outcome.ok, code: outcome.code, durationMs: Date.now() - started, changedPaths: outcome.changeset?.files.map(file => file.path) ?? [], files });
    return outcome;
  }

  private async dispatch(tool: WorkspaceToolName, args: Record<string, unknown>, signal?: AbortSignal): Promise<WorkspaceToolOutcome> {
    const { policy } = this.options;
    switch (tool) {
      case 'project_tree': {
        const tree = await projectTree(policy, { path: typeof args.path === 'string' ? args.path : undefined, maxDepth: typeof args.maxDepth === 'number' ? args.maxDepth : undefined });
        return { ok: true, text: `${tree.files} files\n${tree.text}` };
      }
      case 'search_files':
        return { ok: true, text: renderSearch(await searchFiles(policy, args as unknown as SearchRequest)) };
      case 'read_files': {
        const result = await readFiles(policy, args.files as ReadRequest[]);
        const blocks = result.files.map(file => `=== ${file.path} (lines ${file.startLine}-${file.endLine} of ${file.totalLines}, sha256=${file.sha256}${file.truncated ? ', truncated' : ''})\n${file.content}`);
        const errors = result.errors.map(item => `=== ${item.path} ERROR ${item.code}: ${item.message}`);
        return { ok: result.files.length > 0, code: result.files.length ? undefined : result.errors[0]?.code, text: [...blocks, ...errors].join('\n\n') };
      }
      case 'write_files': {
        const set = await writeFiles(policy, args.files as WriteRequest[]);
        return { ok: true, changeset: set, text: set.files.length ? renderChangeset(set) : 'No changes: every file already had this content.' };
      }
      case 'apply_patch': {
        const set = await applyPatch(policy, args as PatchRequest);
        return { ok: true, changeset: set, text: set.files.length ? renderChangeset(set) : 'No changes: the patch produced identical content.' };
      }
      case 'run_command': {
        const result = await runCommand(args.command, { ...this.options.command, cwd: policy.root, signal });
        this.commands.push(result);
        const status = result.timedOut ? 'TIMED OUT' : result.ok ? 'PASSED' : `FAILED (exit ${result.exitCode})`;
        return { ok: result.ok, code: result.ok ? undefined : result.timedOut ? 'COMMAND_TIMEOUT' : 'COMMAND_FAILED', command: result, text: `$ ${result.command}\n${status} in ${result.durationMs}ms\n${result.output}` };
      }
    }
  }
}
