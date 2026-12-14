import { describe, expect, it } from 'vitest';
import { collectHappyAgentSources, type HappyAgentDesktopBootstrap } from './happyAgentDirect';

const agent = (id: string, title: string) => ({ id, title });

describe('Happy Agent direct bootstrap', () => {
    it('collects project, workspace, bot and task agents once, project first', () => {
        const bootstrap: HappyAgentDesktopBootstrap = {
            projects: [{
                id: 'project-1',
                name: 'happy',
                agents: [agent('root', 'Root agent')],
            }],
            workspaces: [{
                id: 'project-1',
                projectId: 'project-1',
                name: 'happy',
                agents: [agent('root', 'Root agent'), agent('child', 'Child agent')],
            }],
            bots: [{
                id: 'bot-1',
                name: 'Chief',
                agent: agent('bot-agent', 'Chief of Staff'),
            }],
            tasks: [{
                id: 'task-1',
                agent: agent('task-agent', 'Ship it'),
            }],
        };

        const sources = collectHappyAgentSources(bootstrap);
        expect(sources.map((source) => source.agent.id)).toEqual([
            'root',
            'child',
            'bot-agent',
            'task-agent',
        ]);
        expect(sources[0].source).toBe('project');
        expect(sources[0].project?.name).toBe('happy');
        expect(sources[1].source).toBe('workspace');
        expect(sources[1].workspace?.name).toBe('happy');
        expect(sources[2].source).toBe('bot');
        expect(sources[3].source).toBe('task');
    });

    it('handles an empty or missing bootstrap', () => {
        expect(collectHappyAgentSources(null)).toEqual([]);
        expect(collectHappyAgentSources({})).toEqual([]);
    });
});
