export interface Template {
	id: string;
	name: string;
	behavior:
		| "create"
		| "append-specific"
		| "append-daily"
		| "prepend-specific"
		| "prepend-daily"
		| "overwrite";
	noteNameFormat: string;
	path: string;
	noteContentFormat: string;
	properties: Property[];
	triggers?: string[];
	vault?: string;
	context?: string;
}

export interface Property {
	id?: string;
	name: string;
	value: string;
	type?: string;
}

export interface ExtractedContent {
	[key: string]: string;
}

export type FilterFunction = (value: string, param?: string) => string | any[];

export interface PromptVariable {
	key: string;
	prompt: string;
	filters?: string;
}

export interface PropertyType {
	name: string;
	type: string;
	defaultValue?: string;
}

export interface Provider {
	id: string;
	name: string;
	baseUrl: string;
	apiKey: string;
	apiKeyRequired?: boolean;
	presetId?: string;
}

export interface Rating {
	rating: number;
	date: string;
}

export type SaveBehavior = "addToObsidian" | "saveFile" | "copyToClipboard";

export interface ReaderSettings {
	fontSize: number;
	lineHeight: number;
	maxWidth: number;
	lightTheme: string;
	darkTheme: string;
	appearance: "auto" | "light" | "dark";
	fonts: string[];
	defaultFont: string;
	blendImages: boolean;
	colorLinks: boolean;
	pinPlayer: boolean;
	autoScroll: boolean;
	highlightActiveLine: boolean;
	customCss: string;
}

export interface TranscribeSettings {
	enabled: boolean;
	apiKey: string;
	model: string;
	baseUrl: string;
	/**
	 * 转写提供方协议：openai=OpenAI 兼容 /v1/audio/transcriptions
	 * （SiliconFlow、Groq、DeepInfra、whisper.cpp server 等，换 baseUrl 即用）；
	 * gemini=Google generateContent + inlineData。缺省按 openai（历史配置兼容）。
	 */
	provider?: "openai" | "gemini";
}

/** AI 转写设置的默认值（storage 默认 / 路由兜底 / 设置页回填统一引用）。 */
export const DEFAULT_TRANSCRIBE_SETTINGS: TranscribeSettings = {
	enabled: true,
	apiKey: "",
	model: "Qwen/Qwen3-ASR-1.7B",
	baseUrl: "https://api.siliconflow.cn",
	provider: "openai",
};

export interface Settings {
	vaults: string[];
	showMoreActionsButton: boolean;
	betaFeatures: boolean;
	legacyMode: boolean;
	silentOpen: boolean;
	openBehavior: "popup" | "embedded" | "reader";
	highlighterEnabled: boolean;
	alwaysShowHighlights: boolean;
	highlightBehavior: string;
	interpreterModel?: string;
	models: ModelConfig[];
	providers: Provider[];
	interpreterEnabled: boolean;
	interpreterAutoRun: boolean;
	defaultPromptContext: string;
	propertyTypes: PropertyType[];
	transcribe?: TranscribeSettings;
	readerSettings: ReaderSettings;
	stats: {
		addToObsidian: number;
		saveFile: number;
		copyToClipboard: number;
		share: number;
	};
	history: HistoryEntry[];
	ratings: Rating[];
	saveBehavior: "addToObsidian" | "saveFile" | "copyToClipboard";
}

export interface ModelConfig {
	id: string;
	providerId: string;
	providerModelId: string;
	name: string;
	enabled: boolean;
}

export interface HistoryEntry {
	datetime: string;
	url: string;
	action: "addToObsidian" | "saveFile" | "copyToClipboard" | "share";
	title?: string;
	vault?: string;
	path?: string;
}

export interface ConversationMessage {
	author: string;
	content: string;
	timestamp?: string;
	metadata?: Record<string, any>;
}

export interface ConversationMetadata {
	title?: string;
	description?: string;
	site: string;
	url: string;
	messageCount: number;
	startTime?: string;
	endTime?: string;
}

export interface Footnote {
	url: string;
	text: string;
}
