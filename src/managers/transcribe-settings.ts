import browser from "../utils/browser-polyfill";
import { loadSettings, saveSettings } from "../utils/storage-utils";
import { DEFAULT_TRANSCRIBE_SETTINGS } from "../types/types";

const PERSIST_DEBOUNCE_MS = 500;

/** provider 预设：value = "协议|baseUrl|推荐模型"（baseUrl 为 custom 时不覆盖） */
interface ProviderPreset {
	provider: "openai" | "gemini";
	baseUrl: string;
	model: string;
}

function parseProviderValue(value: string): ProviderPreset | null {
	const [provider, baseUrl, model] = value.split("|");
	if (provider !== "openai" && provider !== "gemini") return null;
	return { provider, baseUrl, model };
}

function providerSelectValue(
	provider: string | undefined,
	baseUrl: string,
): string {
	if (provider === "gemini") {
		return "gemini|https://generativelanguage.googleapis.com|gemini-2.0-flash";
	}
	if (baseUrl.includes("groq.com")) {
		return "openai|https://api.groq.com/openai|whisper-large-v3-turbo";
	}
	if (baseUrl.includes("siliconflow")) {
		return `openai|${DEFAULT_TRANSCRIBE_SETTINGS.baseUrl}|${DEFAULT_TRANSCRIBE_SETTINGS.model}`;
	}
	return "openai|custom|";
}

/**
 * 「AI 转写」设置区块：提供方（OpenAI 兼容 / Gemini）/ API Key / 模型 / 端点
 * / 缓存管理。用 input + 防抖保存（change 仅失焦触发，用户填完即切页会丢输入）。
 */
export function initTranscribeSettings(): void {
	const apiKey = document.querySelector(
		"#transcribe-api-key",
	) as HTMLInputElement | null;
	const model = document.querySelector(
		"#transcribe-model",
	) as HTMLInputElement | null;
	const baseUrl = document.querySelector(
		"#transcribe-base-url",
	) as HTMLInputElement | null;
	const provider = document.querySelector(
		"#transcribe-provider",
	) as HTMLSelectElement | null;
	const clearCache = document.querySelector(
		"#transcribe-clear-cache",
	) as HTMLButtonElement | null;
	if (!apiKey || !model || !baseUrl) return;

	const persist = () => {
		if (timer) clearTimeout(timer);
		timer = setTimeout(() => {
			void (async () => {
				const settings = await loadSettings();
				const preset = provider ? parseProviderValue(provider.value) : null;
				settings.transcribe = {
					...DEFAULT_TRANSCRIBE_SETTINGS,
					provider: preset?.provider ?? "openai",
					apiKey: apiKey.value.trim(),
					model: model.value.trim() || DEFAULT_TRANSCRIBE_SETTINGS.model,
					baseUrl:
						baseUrl.value.trim() || DEFAULT_TRANSCRIBE_SETTINGS.baseUrl,
				};
				await saveSettings(settings);
			})();
		}, PERSIST_DEBOUNCE_MS);
	};
	let timer: ReturnType<typeof setTimeout> | null = null;

	void (async () => {
		const settings = await loadSettings();
		const t = settings.transcribe ?? DEFAULT_TRANSCRIBE_SETTINGS;
		apiKey.value = t.apiKey;
		model.value = t.model;
		baseUrl.value = t.baseUrl;
		if (provider) {
			provider.value = providerSelectValue(t.provider, t.baseUrl);
		}
	})();

	apiKey.addEventListener("input", persist);
	model.addEventListener("input", persist);
	baseUrl.addEventListener("input", persist);
	// 切换提供方：自动填端点与推荐模型（自定义项不动，交给用户输入）
	provider?.addEventListener("change", () => {
		const preset = provider.value
			? parseProviderValue(provider.value)
			: null;
		if (!preset) return;
		if (preset.baseUrl !== "custom") {
			baseUrl.value = preset.baseUrl;
			if (preset.model) model.value = preset.model;
		}
		persist();
	});

	clearCache?.addEventListener("click", () => {
		clearCache.disabled = true;
		void browser.runtime
			.sendMessage({ action: "clearAllTranscribeCache" })
			.then((resp: any) => {
				clearCache.textContent = resp?.success
					? `已清除 ${resp.removed} 条缓存`
					: "清除失败，请重试";
			})
			.catch(() => {
				clearCache.textContent = "清除失败，请重试";
			})
			.finally(() => {
				setTimeout(() => {
					clearCache.disabled = false;
					clearCache.textContent = "清除全部转写缓存";
				}, 2500);
			});
	});

	window.addEventListener("beforeunload", () => {
		if (timer) clearTimeout(timer);
		// 离开页面前立即落盘未防抖的输入
		void (async () => {
			const settings = await loadSettings();
			const preset = provider ? parseProviderValue(provider.value) : null;
			settings.transcribe = {
				...DEFAULT_TRANSCRIBE_SETTINGS,
				provider: preset?.provider ?? "openai",
				apiKey: apiKey.value.trim(),
				model: model.value.trim() || DEFAULT_TRANSCRIBE_SETTINGS.model,
				baseUrl: baseUrl.value.trim() || DEFAULT_TRANSCRIBE_SETTINGS.baseUrl,
			};
			await saveSettings(settings);
		})();
	});
}
