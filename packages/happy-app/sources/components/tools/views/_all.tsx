import * as React from 'react';
import { EditView } from './EditView';
import { BashView } from './BashView';
import { Message, ToolCall } from '@/sync/typesMessage';
import { Metadata } from '@/sync/storageTypes';
import { WriteView } from './WriteView';
import { TodoView } from './TodoView';
import { ExitPlanToolView } from './ExitPlanToolView';
import { MultiEditView } from './MultiEditView';
import { TaskView } from './TaskView';
import { TaskTrackerView } from './TaskTrackerView';
import { BashViewFull } from './BashViewFull';
import { EditViewFull } from './EditViewFull';
import { MultiEditViewFull } from './MultiEditViewFull';
import { CodexBashView } from './CodexBashView';
import { CodexPatchView } from './CodexPatchView';
import { CursorBashViewFull } from './CursorBashViewFull';
import { CursorEditViewFull } from './CursorEditViewFull';
import { CursorWriteViewFull } from './CursorWriteViewFull';
import { WriteViewFull } from './WriteViewFull';
import { CodexDiffView } from './CodexDiffView';
import { AskUserQuestionView } from './AskUserQuestionView';
import { GeminiEditView } from './GeminiEditView';
import { GeminiExecuteView } from './GeminiExecuteView';
import { CursorEditView } from './CursorEditView';
import { CursorWriteView } from './CursorWriteView';
import { AgentViewFull } from './AgentViewFull';
import { SkillView } from './SkillView';
import { FileView } from './FileView';
import { SendMessageView } from './SendMessageView';
import { ListAgentsView } from './ListAgentsView';
import { ScheduleWakeupView } from './ScheduleWakeupView';
import { ReadViewFull } from './ReadViewFull';
import { SearchViewFull } from './SearchViewFull';
import { ViewImageFull } from './ViewImageFull';
import { ApplyPatchFull } from './ApplyPatchFull';
import { ShellControlFull } from './ShellControlFull';
import { MCPFullView } from './MCPFullView';

export type ToolViewProps = {
    tool: ToolCall;
    metadata: Metadata | null;
    messages: Message[];
    sessionId?: string;
    /** Message id of the ToolCallMessage that owns this tool — used for lazy content cache update. */
    messageId?: string;
    /** When true, used in session card: truncate summary (e.g. numberOfLines). When false/undefined, used in detail: show full content. */
    compact?: boolean;
}

// Type for tool view components
export type ToolViewComponent = React.ComponentType<ToolViewProps>;

// Registry of tool-specific view components
export const toolViewRegistry: Record<string, ToolViewComponent> = {
    Edit: EditView,
    CursorEdit: CursorEditView,
    Bash: BashView,
    exec_command: BashView,
    CursorBash: BashView,
    CursorWrite: CursorWriteView,
    CodexBash: CodexBashView,
    CodexPatch: CodexPatchView,
    CodexDiff: CodexDiffView,
    GeminiDiff: CodexDiffView,
    Write: WriteView,
    TodoWrite: TodoView,
    ExitPlanMode: ExitPlanToolView,
    exit_plan_mode: ExitPlanToolView,
    MultiEdit: MultiEditView,
    Task: TaskView,
    Agent: TaskView,
    TaskCreate: TaskTrackerView,
    TaskUpdate: TaskTrackerView,
    AskUserQuestion: AskUserQuestionView,
    request_user_input: AskUserQuestionView,
    ask_user_question: AskUserQuestionView,
    Skill: SkillView,
    // File attachment events (encrypted image/file blobs)
    file: FileView,
    SendMessage: SendMessageView,
    ListAgents: ListAgentsView,
    Workflow: TaskView,
    workflow: TaskView,
    ScheduleWakeup: ScheduleWakeupView,
    // Gemini tools (lowercase)
    edit: GeminiEditView,
    execute: GeminiExecuteView,
};

export const toolFullViewRegistry: Record<string, ToolViewComponent> = {
    Bash: BashViewFull,
    exec_command: BashViewFull,
    CodexBash: BashViewFull,
    GeminiBash: BashViewFull,
    shell: BashViewFull,
    run_terminal_command: BashViewFull,
    CursorBash: CursorBashViewFull,
    CursorEdit: CursorEditViewFull,
    CursorWrite: CursorWriteViewFull,
    Edit: EditViewFull,
    search_replace: EditViewFull,
    Write: WriteViewFull,
    write: WriteViewFull,
    Read: ReadViewFull,
    read: ReadViewFull,
    read_file: ReadViewFull,
    edit_file: EditViewFull,
    write_file: WriteViewFull,
    list_files: SearchViewFull,
    search_files: SearchViewFull,
    Glob: SearchViewFull,
    Grep: SearchViewFull,
    grep: SearchViewFull,
    LS: SearchViewFull,
    MultiEdit: MultiEditViewFull,
    apply_patch: ApplyPatchFull,
    CodexPatch: ApplyPatchFull,
    GeminiPatch: ApplyPatchFull,
    view_image: ViewImageFull,
    write_stdin: ShellControlFull,
    BashInput: ShellControlFull,
    BashOutput: ShellControlFull,
    send_command_input: ShellControlFull,
    kill_session: ShellControlFull,
    BashStop: ShellControlFull,
    kill_command_or_subagent: ShellControlFull,
    get_command_or_subagent_output: ShellControlFull,
    CodexDiff: CodexDiffView,
    TodoWrite: TodoView,
    ExitPlanMode: ExitPlanToolView,
    exit_plan_mode: ExitPlanToolView,
    // The answer is the content: on the message page there is no card header to carry it, and the
    // generic body would render the structured result as raw JSON (or, when the card reads as an
    // error, as "[object Object]").
    AskUserQuestion: AskUserQuestionView,
    request_user_input: AskUserQuestionView,
    ask_user_question: AskUserQuestionView,
    // Gemini
    edit: GeminiEditView,
    execute: GeminiExecuteView,
    Task: TaskView, // Task output is in children (sidechain agent-text), not tool.result
    TaskCreate: TaskTrackerView,
    TaskUpdate: TaskTrackerView,
    ScheduleWakeup: ScheduleWakeupView,
    Skill: SkillView,
    file: FileView,
    Agent: AgentViewFull,
    Workflow: TaskView,
    workflow: TaskView,
    // A message to another session and the list of sessions it could go to: both are read in full
    // on the message page, where the card in the transcript has only room for a line.
    SendMessage: SendMessageView,
    ListAgents: ListAgentsView,
};

// Helper function to get the appropriate view component for a tool
export function getToolViewComponent(toolName: string): ToolViewComponent | null {
    return toolViewRegistry[toolName] || null;
}

// Helper function to get the full view component for a tool
export function getToolFullViewComponent(toolName: string): ToolViewComponent | null {
    if (toolName.startsWith('mcp__')) return MCPFullView;
    return toolFullViewRegistry[toolName] || null;
}

// Export individual components
export { EditView } from './EditView';
export { BashView } from './BashView';
export { CodexBashView } from './CodexBashView';
export { CodexPatchView } from './CodexPatchView';
export { CodexDiffView } from './CodexDiffView';
export { BashViewFull } from './BashViewFull';
export { CursorEditViewFull } from './CursorEditViewFull';
export { CursorWriteViewFull } from './CursorWriteViewFull';
export { WriteViewFull } from './WriteViewFull';
export { EditViewFull } from './EditViewFull';
export { MultiEditViewFull } from './MultiEditViewFull';
export { ExitPlanToolView } from './ExitPlanToolView';
export { MultiEditView } from './MultiEditView';
export { TaskView } from './TaskView';
export { AskUserQuestionView } from './AskUserQuestionView';
export { GeminiEditView } from './GeminiEditView';
export { GeminiExecuteView } from './GeminiExecuteView';
export { CursorEditView } from './CursorEditView';
export { CursorWriteView } from './CursorWriteView';
export { AgentViewFull } from './AgentViewFull';
export { FileView } from './FileView';
