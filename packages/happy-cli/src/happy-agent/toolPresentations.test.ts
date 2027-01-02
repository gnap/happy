import { describe, expect, it } from 'vitest';
import { agentWirePresentationSchema } from '@slopus/happy-wire';
import { presentationForToolCall } from './toolPresentations';

const PNG_1x1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

function valid(input: Parameters<typeof presentationForToolCall>[0]) {
  const presentation = presentationForToolCall(input);
  expect(presentation).toBeDefined();
  const parsed = agentWirePresentationSchema.safeParse(presentation);
  expect(parsed.success, JSON.stringify(parsed.success ? null : parsed.error.issues)).toBe(true);
  return presentation!;
}

describe('presentationForToolCall', () => {
  it('maps exploration tools to exploration operations', () => {
    expect(valid({ name: 'read_file', args: { path: 'src/a.ts' }, result: '1|const a = 1;' })).toMatchObject({
      type: 'exploration',
      operations: [{ kind: 'read', name: 'src/a.ts' }],
    });
    expect(valid({ name: 'list_files', args: {}, result: '.\nsrc' })).toMatchObject({
      type: 'exploration',
      operations: [{ kind: 'list', target: '.' }],
    });
    expect(valid({ name: 'search_files', args: { pattern: 'reviewer', path: 'src' }, result: 'src/a.ts:1:reviewer' })).toMatchObject({
      type: 'exploration',
      operations: [{ kind: 'search', command: 'rg reviewer', path: 'src', query: 'reviewer' }],
    });
    expect(valid({ name: 'list_dir', args: { target_directory: 'src' }, result: { entries: ['a.ts'] } })).toMatchObject({
      type: 'exploration',
      operations: [{ kind: 'list', target: 'src' }],
    });
    expect(valid({ name: 'read_file', args: { target_file: 'src/a.ts' }, result: { total_lines: 2 } })).toMatchObject({
      type: 'exploration',
      operations: [{ kind: 'read', name: 'src/a.ts' }],
    });
  });

  it('maps shell and background terminal tools', () => {
    expect(valid({
      name: 'exec_command',
      args: { cmd: 'pnpm test' },
      result: '4 tests passed',
      status: 'completed',
    })).toMatchObject({
      type: 'exec_command',
      command: 'pnpm test',
      output: '4 tests passed',
      terminalId: null,
    });
    expect(valid({
      name: 'run_terminal_command',
      args: { command: 'pnpm test', description: 'Run tests' },
      result: { stdout: 'ok', stderr: '' },
    })).toMatchObject({
      type: 'exec_command',
      command: 'pnpm test',
    });
    expect(valid({
      name: 'exec_command',
      args: { cmd: 'pnpm dev' },
      result: { output: 'ready', session_id: 7 },
    })).toMatchObject({ terminalId: '7', output: 'ready' });
    expect(valid({
      name: 'write_stdin',
      args: { session_id: 7, chars: 'q\n' },
      result: 'stopped',
    })).toMatchObject({
      type: 'background_terminal_interaction',
      command: 'terminal 7',
      input: 'q\n',
      terminalId: '7',
    });
    expect(valid({
      name: 'BashInput',
      args: { bash_id: 'proc-1', input: 'yes\n' },
      result: { bash_id: 'proc-1', command: 'read line', output: 'yes\n', status: 'exited' },
    })).toMatchObject({
      type: 'background_terminal_interaction',
      command: 'read line',
      input: 'yes\n',
      terminalId: 'proc-1',
      output: 'yes\n',
    });
    expect(valid({
      name: 'bash_input',
      args: { task_id: 'proc-2', input: '\u0003' },
      result: { task_id: 'proc-2', output: 'interrupted' },
    })).toMatchObject({
      type: 'background_terminal_interaction',
      command: 'terminal proc-2',
      input: '\u0003',
      terminalId: 'proc-2',
      output: 'interrupted',
    });
  });

  it('maps patches and file writes to file_diff with hunks', () => {
    const patch = [
      '*** Begin Patch',
      '*** Update File: src/a.ts',
      '@@ -1,2 +1,2 @@',
      ' const a = 1;',
      '-const b = 2;',
      '+const b = 3;',
      '*** End Patch',
    ].join('\n');
    const diff = valid({ name: 'apply_patch', args: { input: patch }, result: 'Success. Updated the following files:\nM src/a.ts' });
    expect(diff).toMatchObject({
      type: 'file_diff',
      files: [{
        path: 'src/a.ts',
        kind: 'update',
        added: 1,
        deleted: 1,
        language: 'typescript',
        hunks: [{
          oldStart: 1,
          newStart: 1,
          lines: [
            { kind: 'context', text: 'const a = 1;' },
            { kind: 'delete', text: 'const b = 2;' },
            { kind: 'add', text: 'const b = 3;' },
          ],
        }],
      }],
    });
    expect(valid({
      name: 'edit_file',
      args: { path: 'src/a.ts', old_string: 'old', new_string: 'new' },
      result: 'Edited src/a.ts (1 replacement).',
    })).toMatchObject({
      type: 'file_diff',
      files: [{ path: 'src/a.ts', added: 1, deleted: 1 }],
    });
    expect(valid({
      name: 'write_file',
      args: { path: 'src/new.ts', content: 'a\nb' },
      result: 'Created src/new.ts (3 bytes).',
    })).toMatchObject({
      type: 'file_diff',
      files: [{ path: 'src/new.ts', kind: 'add', added: 2, deleted: 0 }],
    });
  });

  it('maps search sources and web target', () => {
    expect(valid({
      name: 'web_search',
      args: { query: 'typebox' },
      result: 'Useful links https://example.test/docs',
      status: 'completed',
    })).toMatchObject({
      type: 'search',
      query: 'typebox',
      target: 'web',
      sources: [{ title: 'https://example.test/docs', url: 'https://example.test/docs' }],
    });
    expect(valid({
      name: 'x_search',
      args: { query: 'happy agent' },
      result: { sources: [{ title: 'Post', url: 'https://x.com/a/status/1' }] },
    })).toMatchObject({ target: 'x', sources: [{ title: 'Post' }] });
  });

  it('maps create_agent output to agent_spawn', () => {
    expect(valid({
      name: 'create_agent',
      args: { prompt: 'do it', harness: 'claude-code', model: 'sonnet' },
      result: 'Sub-agent abcdef123456 (Claude Code · sonnet) finished:\nCHILD:done',
    })).toMatchObject({
      type: 'agent_spawn',
      model: { providerId: 'claude-code', modelId: 'sonnet', name: 'sonnet' },
      agentId: 'abcdef123456',
    });
    expect(valid({
      name: 'create_agent',
      args: { prompt: 'do it', harness: 'claude-code', model: 'sonnet', background: true },
      result: 'Sub-agent abcdef123456 (Claude Code · sonnet) started in background:\nUse agent_status with agent_id="abcdef123456" to collect its result.',
    })).toMatchObject({
      type: 'agent_spawn',
      agentId: 'abcdef123456',
      background: true,
    });
  });

  it('maps present_files call arguments to a valid fallback media presentation', () => {
    expect(valid({
      name: 'present_files',
      args: { paths: ['/tmp/shot.png', '/tmp/notes.pdf'] },
      result: 'presented',
      status: 'completed',
    })).toMatchObject({
      type: 'media',
      layout: { type: 'columns', columns: 2 },
      items: [
        { kind: 'image', name: 'shot.png', width: 1, height: 1, thumbhash: '' },
        { kind: 'document', name: 'notes.pdf' },
      ],
    });
  });

  it('maps view_image to a media presentation with dimensions and data', () => {
    const media = valid({
      name: 'view_image',
      args: { path: '/tmp/shot.png' },
      result: { path: '/tmp/shot.png', mime_type: 'image/png', data: PNG_1x1, bytes: 70 },
      status: 'completed',
    });
    expect(media).toMatchObject({
      type: 'media',
      layout: { type: 'columns', columns: 1 },
      items: [{
        kind: 'image', name: 'shot.png', mimeType: 'image/png', size: 70, width: 1, height: 1, data: PNG_1x1,
        source: { path: '/tmp/shot.png', absolutePath: '/tmp/shot.png' },
      }],
    });
  });

  it('maps artifact, gen_ui, page and user_input results', () => {
    expect(valid({
      name: 'create_artifact',
      args: { title: 'Review notes', artifactType: 'markdown' },
      result: { artifactId: 'artifact-1', version: 2, artifactType: 'markdown', title: 'Review notes', shows: 'latest' },
    })).toMatchObject({
      type: 'artifact', artifactId: 'artifact-1', version: 2, artifactType: 'markdown', title: 'Review notes', shows: 'latest',
    });
    const document = { genuiRender: 1, root: 'root', elements: { root: { type: 'text', spans: [{ text: 'Hi' }], role: 'body' } } };
    expect(valid({ name: 'gen_ui', args: {}, result: { document } })).toEqual({ type: 'gen_ui', document });
    expect(valid({
      name: 'show_page',
      args: { url: 'http://localhost:5173/', title: 'Dev server', display: 'side' },
    })).toMatchObject({ type: 'page', url: 'http://localhost:5173/', display: 'side' });
    expect(valid({
      name: 'AskUserQuestion',
      args: {
        questions: [{
          question: 'Who should review?',
          header: 'Reviewer',
          options: [{ label: 'Steve' }],
        }],
      },
      result: 'User answered:\nReviewer: Steve',
    })).toMatchObject({
      type: 'user_input',
      questions: [{ id: 'q0', header: 'Reviewer', options: [{ label: 'Steve', description: '' }] }],
      answers: { q0: ['Steve'] },
    });
  });

  it('keeps explicit presentations and ignores unknown tools', () => {
    expect(valid({
      name: 'future_tool',
      args: {},
      result: { presentation: { type: 'page', url: 'https://example.test', title: 'Future', display: null } },
    })).toMatchObject({ type: 'page', url: 'https://example.test' });
    expect(presentationForToolCall({ name: 'unknown_tool', args: {}, result: 'ok' })).toBeUndefined();
  });
});
