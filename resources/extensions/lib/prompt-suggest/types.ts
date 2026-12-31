export interface PromptSuggestStats {
  shown: number;
  accepted: number;
  errors: number;
  inputTokens: number;
  outputTokens: number;
  estCostUsd: number;
}

export interface PromptSuggestPrefs {
  enabled: boolean;
  stats: PromptSuggestStats;
}

export interface SuggestionUsage {
  inputTokens: number;
  outputTokens: number;
  estCostUsd: number;
}

export interface SuggestionContext {
  systemPrompt: string;
  userMessage: string;
  messageCount: number;
}

export interface GhostRenderOptions {
  minColumns?: number;
  hintText?: string;
  styleText?: (text: string) => string;
}

export interface EditorLike {
  focused?: boolean;
  getText(): string;
  setText(text: string): void;
  insertTextAtCursor?(text: string): void;
  isShowingAutocomplete?(): boolean;
  handleInput(data: string): void;
  render(width: number): string[];
}

export interface SuggestionController {
  getDisplayedGhost(): string | undefined;
  isEnabled(): boolean;
  styleGhost?(text: string): string;
  onAccepted(text: string): void;
  onBeforeInput(editor: EditorLike, data: string): void;
  onAfterInput(editor: EditorLike, data: string): void;
}
