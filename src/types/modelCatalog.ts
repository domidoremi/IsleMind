import type { AIModel, ProviderType, ProviderModelConfigurationContext, ModelFieldEvidence } from './providerContracts'
import { applyModelDeploymentConfiguration, modelFieldIsDeploymentDeclared, MODEL_DEPLOYMENT_FIELDS } from './modelDeployment'
import { getModelsDevReference, modelsDevProviderId } from './modelsDevCatalog'
import { modelAliasMatchKey, normalizeModelId } from '../utils/modelId'
export const DEFAULT_MODELS: readonly AIModel[] = [
  model('gpt-6.2-astra', 'GPT-6.2 Astra', 'openai', 1050000, 128000, 8192, true, false, false, { supportsTools: true, preferredEndpoint: 'responses', reasoningMode: 'openai-effort', reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'], sourceUrl: 'https://developers.openai.com/api/docs/models/gpt-6.2-astra', verifiedAt: '2026-11-26' }),
  model('gpt-6.2-sol', 'GPT-6.2 Sol', 'openai', 1050000, 128000, 8192, true, false, false, { supportsTools: true, preferredEndpoint: 'responses', reasoningMode: 'openai-effort', reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'], sourceUrl: 'https://developers.openai.com/api/docs/models/gpt-6.2-sol', verifiedAt: '2026-11-26' }),
  model('gpt-6.1-terra', 'GPT-6.1 Terra', 'openai', 1050000, 128000, 8192, true, false, false, { supportsTools: true, preferredEndpoint: 'responses', reasoningMode: 'openai-effort', reasoningEfforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'], sourceUrl: 'https://developers.openai.com/api/docs/models/gpt-6.1-terra', verifiedAt: '2026-11-26' }),
  model('gpt-6.1-sol', 'GPT-6.1 Sol', 'openai', 1050000, 128000, 8192, true, false, false, { supportsTools: true, preferredEndpoint: 'responses', reasoningMode: 'openai-effort', reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'], sourceUrl: 'https://developers.openai.com/api/docs/models/gpt-6.1-sol', verifiedAt: '2026-11-26' }),
  model('gpt-6-luna', 'GPT-6 Luna', 'openai', 1050000, 128000, 8192, true, false, false, { supportsTools: true, preferredEndpoint: 'responses', reasoningMode: 'openai-effort', reasoningEfforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'], sourceUrl: 'https://developers.openai.com/api/docs/models/gpt-6-luna', verifiedAt: '2026-11-26' }),
  model('gpt-6-sol', 'GPT-6 Sol', 'openai', 1050000, 128000, 8192, true, false, false, { supportsTools: true, preferredEndpoint: 'responses', reasoningMode: 'openai-effort', reasoningEfforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'], sourceUrl: 'https://developers.openai.com/api/docs/models/gpt-6-sol', verifiedAt: '2026-11-26' }),
  model('gpt-6-astra', 'GPT-6 Astra', 'openai', 1050000, 128000, 8192, true, false, false, { supportsTools: true, preferredEndpoint: 'responses', reasoningMode: 'openai-effort', reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'], sourceUrl: 'https://developers.openai.com/api/docs/models/gpt-6-astra', verifiedAt: '2026-09-19' }),
  model('gpt-5.6-sol', 'GPT-5.6 Sol', 'openai', 1050000, 128000, 8192, true, false, false, { supportsTools: true, preferredEndpoint: 'responses', reasoningMode: 'openai-effort', reasoningEfforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'], sourceUrl: 'https://developers.openai.com/api/docs/models/gpt-5.6-sol', verifiedAt: '2026-09-19' }),
  model('gpt-5.6-terra', 'GPT-5.6 Terra', 'openai', 1050000, 128000, 8192, true, false, false, { supportsTools: true, preferredEndpoint: 'responses', reasoningMode: 'openai-effort', reasoningEfforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'], sourceUrl: 'https://developers.openai.com/api/docs/models/gpt-5.6-terra', verifiedAt: '2026-08-26' }),
  model('gpt-5.6-luna', 'GPT-5.6 Luna', 'openai', 1050000, 128000, 8192, true, false, false, { supportsTools: true, preferredEndpoint: 'responses', reasoningMode: 'openai-effort', reasoningEfforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'], sourceUrl: 'https://developers.openai.com/api/docs/models/gpt-5.6-luna', verifiedAt: '2026-08-26' }),
  model('gpt-5.6-cyber', 'GPT-5.6 Cyber', 'openai', 400000, 128000, 8192, true, false, false, { supportsTools: true, preferredEndpoint: 'responses', reasoningMode: 'openai-effort', reasoningEfforts: ['low', 'medium', 'high', 'xhigh'], sourceUrl: 'https://developers.openai.com/api/docs/models/gpt-5.6-cyber', verifiedAt: '2026-08-26' }),
  model('gpt-5.6', 'GPT-5.6 (alias)', 'openai', 1050000, 128000, 8192, true, false, false, { supportsTools: true, preferredEndpoint: 'responses', reasoningMode: 'openai-effort', reasoningEfforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'], sourceUrl: 'https://developers.openai.com/api/docs/models/gpt-5.6-sol', verifiedAt: '2026-08-26' }),
  model('gpt-5.5', 'GPT-5.5', 'openai', 1050000, 128000, 8192, true, true, false, { supportsTools: true, preferredEndpoint: 'responses', reasoningMode: 'openai-effort', reasoningEfforts: ['none', 'low', 'medium', 'high', 'xhigh'], sourceUrl: 'https://developers.openai.com/api/docs/models', verifiedAt: '2026-08-26' }),
  model('gpt-5.5-pro', 'GPT-5.5 Pro', 'openai', 1050000, 128000, 8192, true, true, false, { supportsTools: true, supportsStreaming: false, preferredEndpoint: 'responses', reasoningMode: 'openai-effort', reasoningEfforts: ['medium', 'high', 'xhigh'], sourceUrl: 'https://developers.openai.com/api/docs/models/gpt-5.5-pro', verifiedAt: '2026-06-10' }),
  model('gpt-5.4', 'GPT-5.4', 'openai', 1050000, 128000, 8192, true, true, false, { supportsTools: true, preferredEndpoint: 'responses', reasoningMode: 'openai-effort', reasoningEfforts: ['none', 'low', 'medium', 'high', 'xhigh'], sourceUrl: 'https://developers.openai.com/api/docs/models/gpt-5.4', verifiedAt: '2026-06-10' }),
  model('gpt-5.4-pro', 'GPT-5.4 Pro', 'openai', 1050000, 128000, 8192, true, true, false, { supportsTools: true, preferredEndpoint: 'responses', reasoningMode: 'openai-effort', reasoningEfforts: ['medium', 'high', 'xhigh'], sourceUrl: 'https://developers.openai.com/api/docs/models/gpt-5.4-pro', verifiedAt: '2026-06-10' }),
  model('gpt-5.4-mini', 'GPT-5.4 Mini', 'openai', 400000, 128000, 4096, true, true, false, { supportsTools: true, preferredEndpoint: 'responses', reasoningMode: 'openai-effort', reasoningEfforts: ['none', 'low', 'medium', 'high', 'xhigh'], sourceUrl: 'https://developers.openai.com/api/docs/models/gpt-5.4-mini', verifiedAt: '2026-06-10' }),
  model('gpt-5.4-nano', 'GPT-5.4 Nano', 'openai', 400000, 128000, 2048, true, true, false, { supportsTools: true, preferredEndpoint: 'responses', reasoningMode: 'openai-effort', reasoningEfforts: ['none', 'low', 'medium', 'high', 'xhigh'], sourceUrl: 'https://developers.openai.com/api/docs/models/gpt-5.4-nano', verifiedAt: '2026-06-10' }),
  model('gpt-5.2', 'GPT-5.2', 'openai', 400000, 128000, 8192, true, true, false, { supportsTools: true, preferredEndpoint: 'responses', reasoningMode: 'openai-effort', reasoningEfforts: ['none', 'low', 'medium', 'high', 'xhigh'], sourceUrl: 'https://developers.openai.com/api/docs/models/gpt-5.2', verifiedAt: '2026-05-25' }),
  model('gpt-5.2-chat-latest', 'GPT-5.2 Chat', 'openai', 128000, 16384, 8192, true, true, false, { supportsTools: true, preferredEndpoint: 'responses', sourceUrl: 'https://developers.openai.com/api/docs/models/gpt-5.2-chat-latest', verifiedAt: '2026-05-25' }),
  model('gpt-5.2-pro', 'GPT-5.2 Pro', 'openai', 400000, 128000, 8192, true, true, false, { supportsTools: true, preferredEndpoint: 'responses', reasoningMode: 'openai-effort', reasoningEfforts: ['medium', 'high', 'xhigh'], sourceUrl: 'https://developers.openai.com/api/docs/models/gpt-5.2-pro', verifiedAt: '2026-05-25' }),
  model('gpt-5', 'GPT-5', 'openai', 400000, 128000, 8192, true, true, false, { supportsTools: true, preferredEndpoint: 'responses', reasoningMode: 'openai-effort', reasoningEfforts: ['minimal', 'low', 'medium', 'high'], sourceUrl: 'https://developers.openai.com/api/docs/models/gpt-5', verifiedAt: '2026-05-25' }),
  model('gpt-5-mini', 'GPT-5 Mini', 'openai', 400000, 128000, 4096, true, true, true, { supportsTools: true, preferredEndpoint: 'responses', reasoningMode: 'openai-effort', reasoningEfforts: ['minimal', 'low', 'medium', 'high'], sourceUrl: 'https://developers.openai.com/api/docs/models/gpt-5-mini', verifiedAt: '2026-12-29', deprecatedReason: 'Official model page marks this model Shut down. Existing configurations are retained for review and migration; this does not imply model availability.' }),
  model('gpt-5-nano', 'GPT-5 Nano', 'openai', 400000, 128000, 2048, true, true, true, { supportsTools: true, preferredEndpoint: 'responses', reasoningMode: 'openai-effort', reasoningEfforts: ['minimal', 'low', 'medium', 'high'], sourceUrl: 'https://developers.openai.com/api/docs/models/gpt-5-nano', verifiedAt: '2026-12-29', deprecatedReason: 'Official model page marks this model Shut down. Existing configurations are retained for review and migration; this does not imply model availability.' }),
  model('gpt-4.1', 'GPT-4.1', 'openai', 1047576, 32768, 4096, true, false, false, { supportsTools: true }),
  model('gpt-4.1-mini', 'GPT-4.1 Mini', 'openai', 1047576, 32768, 4096, true, false, false, { supportsTools: true }),
  model('gpt-4.1-nano', 'GPT-4.1 Nano', 'openai', 1047576, 32768, 2048, true, false, false, { supportsTools: true }),
  model('gpt-4o', 'GPT-4o', 'openai', 128000, 16384, 4096, true, false, false, { supportsTools: true }),
  model('gpt-4o-mini', 'GPT-4o Mini', 'openai', 128000, 16384, 4096, true, false, false, { supportsTools: true }),
  model('claude-fable-5-2', 'Claude Fable 5.2', 'anthropic', 1000000, 128000, 8192, true, true, false, { supportsTools: true, reasoningMode: 'anthropic-thinking', reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'], sourceUrl: 'https://platform.claude.com/docs/en/models/fable-5-2/overview', verifiedAt: '2026-11-26' }),
  model('claude-opus-5-5', 'Claude Opus 5.5', 'anthropic', 1000000, 128000, 8192, true, true, false, { supportsTools: true, reasoningMode: 'anthropic-thinking', reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'], sourceUrl: 'https://platform.claude.com/docs/en/models/opus-5-5/overview', verifiedAt: '2026-11-26' }),
  model('claude-sonnet-5-5', 'Claude Sonnet 5.5', 'anthropic', 1000000, 128000, 8192, true, true, false, { supportsTools: true, reasoningMode: 'anthropic-thinking', reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'], sourceUrl: 'https://platform.claude.com/docs/en/models/sonnet-5-5/overview', verifiedAt: '2026-11-26' }),
  model('claude-haiku-5-5', 'Claude Haiku 5.5', 'anthropic', 1000000, 128000, 8192, true, true, false, { supportsTools: true, reasoningMode: 'anthropic-thinking', reasoningEfforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'], sourceUrl: 'https://platform.claude.com/docs/en/models/haiku-5-5/overview', verifiedAt: '2026-11-26' }),
  model('claude-fable-5-1', 'Claude Fable 5.1', 'anthropic', 1000000, 128000, 8192, true, true, false, { supportsTools: true, reasoningMode: 'anthropic-thinking', reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'], sourceUrl: 'https://platform.claude.com/docs/en/models/fable-5-1/overview', verifiedAt: '2026-09-19' }),
  model('claude-fable-5', 'Claude Fable 5', 'anthropic', 1000000, 128000, 8192, true, true, false, { supportsTools: true, reasoningMode: 'anthropic-thinking', reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'], sourceUrl: 'https://platform.claude.com/docs/en/models/fable-5/overview', verifiedAt: '2026-09-19' }),
  model('claude-opus-5', 'Claude Opus 5', 'anthropic', 1000000, 128000, 8192, true, true, false, { supportsTools: true, reasoningMode: 'anthropic-thinking', reasoningEfforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'], sourceUrl: 'https://platform.claude.com/docs/en/about-claude/models/migration-guide', verifiedAt: '2026-09-22' }),
  model('claude-sonnet-5', 'Claude Sonnet 5', 'anthropic', 1000000, 128000, 8192, true, true, false, { supportsTools: true, reasoningMode: 'anthropic-thinking', reasoningEfforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'], sourceUrl: 'https://platform.claude.com/docs/en/about-claude/models/migration-guide', verifiedAt: '2026-09-22' }),
  model('claude-mythos-5', 'Claude Mythos 5', 'anthropic', 1000000, 128000, 8192, true, true, false, { supportsTools: true, reasoningMode: 'anthropic-thinking', reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'], sourceUrl: 'https://docs.anthropic.com/en/docs/about-claude/models/overview', verifiedAt: '2026-06-11' }),
  model('claude-fable-5-20260602', 'Claude Fable 5 (compat)', 'anthropic', 1000000, 128000, 8192, true, true, true, { supportsTools: true, reasoningMode: 'anthropic-thinking', reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'], sourceUrl: 'https://github.com/anthropics/anthropic-sdk-typescript/blob/main/src/resources/messages/messages.ts', verifiedAt: '2026-06-11', deprecatedReason: 'Compatibility entry for earlier draft naming; use claude-fable-5.' }),
  model('claude-opus-4-8', 'Claude Opus 4.8', 'anthropic', 1000000, 128000, 8192, true, true, false, { supportsTools: true, reasoningMode: 'anthropic-thinking', reasoningEfforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'], sourceUrl: 'https://docs.anthropic.com/en/docs/about-claude/models/overview', verifiedAt: '2026-06-11' }),
  model('claude-opus-4-7', 'Claude Opus 4.7', 'anthropic', 1000000, 128000, 8192, true, true, false, { supportsTools: true, reasoningMode: 'anthropic-thinking', reasoningEfforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'], sourceUrl: 'https://docs.anthropic.com/en/docs/about-claude/models/overview', verifiedAt: '2026-06-11' }),
  model('claude-opus-4-6', 'Claude Opus 4.6', 'anthropic', 1000000, 128000, 8192, true, true, false, { supportsTools: true, reasoningMode: 'anthropic-thinking', reasoningEfforts: ['none', 'low', 'medium', 'high', 'max'], sourceUrl: 'https://platform.claude.com/docs/en/models/opus-4-6/overview', verifiedAt: '2026-09-23' }),
  model('claude-opus-4-5', 'Claude Opus 4.5', 'anthropic', 200000, 64000, 8192, true, true, true, { supportsTools: true, reasoningMode: 'anthropic-thinking', reasoningEfforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'], sourceUrl: 'https://platform.claude.com/docs/en/about-claude/model-deprecations', verifiedAt: '2026-11-26', deprecatedReason: 'Deprecated; scheduled to retire on 2027-01-22. Use claude-opus-5-5.' }),
  model('claude-sonnet-4-6', 'Claude Sonnet 4.6', 'anthropic', 1000000, 128000, 8192, true, true, false, { supportsTools: true, reasoningMode: 'anthropic-thinking', reasoningEfforts: ['none', 'low', 'medium', 'high', 'max'], sourceUrl: 'https://platform.claude.com/docs/en/models/sonnet-4-6/overview', verifiedAt: '2026-09-23' }),
  model('claude-sonnet-4-5-20250929', 'Claude Sonnet 4.5', 'anthropic', 200000, 64000, 8192, true, true, true, { supportsTools: true, sourceUrl: 'https://platform.claude.com/docs/en/about-claude/model-deprecations', verifiedAt: '2026-11-26', deprecatedReason: 'Deprecated; scheduled to retire on 2026-11-30. Use claude-sonnet-5-5.' }),
  model('claude-haiku-4-5', 'Claude Haiku 4.5', 'anthropic', 200000, 64000, 8192, true, true, false, { supportsTools: true, reasoningMode: 'anthropic-thinking', reasoningEfforts: ['none', 'low', 'medium', 'high', 'xhigh'], sourceUrl: 'https://docs.anthropic.com/en/docs/about-claude/models/overview', verifiedAt: '2026-05-25' }),
  model('claude-haiku-4-5-20251001', 'Claude Haiku 4.5', 'anthropic', 200000, 64000, 8192, true, true, false, { supportsTools: true }),
  model('claude-opus-4-1-20250805', 'Claude Opus 4.1', 'anthropic', 200000, 32000, 4096, true, true, false, { supportsTools: true }),
  model('claude-opus-4-20250514', 'Claude Opus 4', 'anthropic', 200000, 32000, 4096, true, true, false, { supportsTools: true }),
  model('claude-sonnet-4-20250514', 'Claude Sonnet 4', 'anthropic', 200000, 64000, 8192, true, true, false, { supportsTools: true }),
  model('claude-3-7-sonnet-20250219', 'Claude 3.7 Sonnet', 'anthropic', 200000, 64000, 8192, true, true, true, { supportsTools: true }),
  model('claude-3-5-sonnet-20241022', 'Claude 3.5 Sonnet', 'anthropic', 200000, 8192, 4096, true, true, false, { supportsTools: true }),
  model('claude-3-5-haiku-20241022', 'Claude 3.5 Haiku', 'anthropic', 200000, 8192, 4096, true, true, false, { supportsTools: true }),
  model('claude-3-haiku-20240307', 'Claude 3 Haiku', 'anthropic', 200000, 4096, 2048, true, true, true, { supportsTools: true }),
  // Reviewed 2026-11-26: current REST single-request limits. Gemini 4 long decode
  // needs a continuation-token loop; Carbon/Argon non-streaming caps are 32768.
  model('gemini-4-carbon', 'Gemini 4 Carbon', 'google', 1048576, 65536, 32768, true, true, false, { supportsTools: true, maxTemperature: 0, reasoningMode: 'gemini-thinking-level', reasoningEfforts: ['low', 'medium', 'high'], sourceUrl: 'https://aistudio.google.com/docs/models/gemini-4-carbon', verifiedAt: '2026-11-26' }),
  model('gemini-4-neon', 'Gemini 4 Neon', 'google', 1048576, 65536, 65536, true, true, false, { supportsTools: true, maxTemperature: 0, reasoningMode: 'gemini-thinking-level', reasoningEfforts: ['low', 'medium', 'high', 'xhigh'], sourceUrl: 'https://aistudio.google.com/docs/models/gemini-4-neon', verifiedAt: '2026-11-26' }),
  model('gemini-4-hydrogen', 'Gemini 4 Hydrogen', 'google', 1048576, 65536, 65536, true, true, false, { supportsTools: true, maxTemperature: 0, reasoningMode: 'gemini-thinking-level', reasoningEfforts: ['low', 'medium', 'high', 'xhigh'], sourceUrl: 'https://aistudio.google.com/docs/models/gemini-4-hydrogen', verifiedAt: '2026-11-26' }),
  model('gemini-4-argon', 'Gemini 4 Argon', 'google', 1048576, 65536, 32768, true, true, false, { supportsTools: true, maxTemperature: 0, reasoningMode: 'gemini-thinking-level', reasoningEfforts: ['low', 'medium', 'high'], sourceUrl: 'https://aistudio.google.com/docs/models/gemini-4-argon', verifiedAt: '2026-11-26' }),
  model('gemini-3.8-flash', 'Gemini 3.8 Flash', 'google', 1048576, 65536, 8192, true, true, false, { supportsTools: true, reasoningMode: 'gemini-thinking-level', reasoningEfforts: ['low', 'medium', 'high'], sourceUrl: 'https://aistudio.google.com/docs/models/gemini-3.8-flash', verifiedAt: '2026-11-26' }),
  model('gemini-3.5-flash', 'Gemini 3.5 Flash', 'google', 1048576, 65536, 8192, true, true, true, { supportsTools: true, reasoningMode: 'gemini-thinking-level', reasoningEfforts: ['minimal', 'low', 'medium', 'high'], sourceUrl: 'https://aistudio.google.com/docs/models/gemini-3.5-flash', verifiedAt: '2026-11-26', deprecatedReason: 'Deprecated; API requests automatically route to gemini-3.6-flash. The endpoint is not shutting down.' }),
  model('gemini-3.6-flash', 'Gemini 3.6 Flash', 'google', 1048576, 65536, 8192, true, true, false, { supportsTools: true, reasoningMode: 'gemini-thinking-level', reasoningEfforts: ['minimal', 'low', 'medium', 'high'], sourceUrl: 'https://aistudio.google.com/docs/models/gemini-3.6-flash', verifiedAt: '2026-11-26' }),
  model('gemini-3.7-flash', 'Gemini 3.7 Flash', 'google', 1048576, 65536, 8192, true, true, true, { supportsTools: true, reasoningMode: 'gemini-thinking-level', reasoningEfforts: ['low', 'medium', 'high'], sourceUrl: 'https://aistudio.google.com/docs/models/gemini-3.7-flash', verifiedAt: '2026-11-26', deprecatedReason: 'Deprecated; API requests automatically route to gemini-3.8-flash. The endpoint is not shutting down.' }),
  model('gemini-3.5-flash-lite', 'Gemini 3.5 Flash-Lite', 'google', 1048576, 65536, 8192, true, true, false, { supportsTools: true, reasoningMode: 'gemini-thinking-level', reasoningEfforts: ['minimal', 'low', 'medium', 'high'], sourceUrl: 'https://aistudio.google.com/docs/models/gemini-3.5-flash-lite', verifiedAt: '2026-11-26' }),
  model('gemini-3.1-pro', 'Gemini 3.1 Pro (compat)', 'google', 1048576, 65536, 8192, true, true, true, { supportsTools: true, reasoningMode: 'gemini-thinking-level', reasoningEfforts: ['low', 'medium', 'high'], sourceUrl: 'https://aistudio.google.com/docs/models/gemini-3.1-pro-preview', verifiedAt: '2026-11-26', deprecatedReason: 'Compatibility entry; Google lists gemini-3.1-pro-preview as the public model ID. Use gemini-3.1-pro-preview.' }),
  model('gemini-3.1-pro-preview', 'Gemini 3.1 Pro Preview', 'google', 1048576, 65536, 8192, true, true, false, { supportsTools: true, reasoningMode: 'gemini-thinking-level', reasoningEfforts: ['low', 'medium', 'high'], sourceUrl: 'https://aistudio.google.com/docs/models/gemini-3.1-pro-preview', verifiedAt: '2026-11-26' }),
  model('gemini-3.1-flash-lite', 'Gemini 3.1 Flash-Lite', 'google', 1048576, 65536, 8192, true, true, false, { supportsTools: true, reasoningMode: 'gemini-thinking-level', reasoningEfforts: ['minimal', 'low', 'medium', 'high'], sourceUrl: 'https://aistudio.google.com/docs/models/gemini-3.1-flash-lite', verifiedAt: '2026-11-26' }),
  model('gemini-3.1-flash-lite-preview', 'Gemini 3.1 Flash-Lite Preview', 'google', 1048576, 65536, 8192, true, true, true, { supportsTools: true, reasoningMode: 'gemini-thinking-level', reasoningEfforts: ['minimal', 'low', 'medium', 'high'], sourceUrl: 'https://aistudio.google.com/docs/deprecations#gemini-3-deprecated-models', verifiedAt: '2026-11-26', deprecatedReason: 'Shut down on 2026-05-25; use gemini-3.1-flash-lite.' }),
  model('gemini-nano-banana-2.1', 'Gemini Nano Banana 2.1', 'google', 131072, 32768, 8192, true, false, false, { chatCompatible: false, sourceUrl: 'https://aistudio.google.com/docs/models/gemini-nano-banana-2.1', verifiedAt: '2026-11-26' }),
  model('gemini-3.1-flash-lite-image', 'Gemini 3.1 Flash-Lite Image', 'google', 65536, 4096, 4096, true, false, false, { supportsTools: false, chatCompatible: false, sourceUrl: 'https://aistudio.google.com/docs/models/gemini-3.1-flash-lite-image', verifiedAt: '2026-11-26' }),
  model('gemini-3.1-flash-image', 'Gemini 3.1 Flash Image', 'google', 131072, 32768, 8192, true, false, false, { chatCompatible: false, sourceUrl: 'https://aistudio.google.com/docs/models/gemini-3.1-flash-image', verifiedAt: '2026-11-26' }),
  model('gemini-3-pro-image', 'Gemini 3 Pro Image', 'google', 65536, 32768, 8192, true, false, false, { chatCompatible: false, sourceUrl: 'https://aistudio.google.com/docs/models/gemini-3-pro-image', verifiedAt: '2026-11-26' }),
  model('gemini-2.5-flash-image', 'Gemini 2.5 Flash Image', 'google', 65536, 32768, 8192, true, false, false, { chatCompatible: false, sourceUrl: 'https://aistudio.google.com/docs/models/gemini-2.5-flash-image', verifiedAt: '2026-11-26' }),
  model('gemini-2.0-flash', 'Gemini 2.0 Flash', 'google', 1048576, 8192, 4096, true, true, true, { supportsTools: true, sourceUrl: 'https://aistudio.google.com/docs/deprecations#gemini-2.0-deprecated-models', verifiedAt: '2026-11-26', deprecatedReason: 'Shut down on 2026-06-01; use gemini-3.6-flash.' }),
  model('gemini-2.0-flash-lite', 'Gemini 2.0 Flash-Lite', 'google', 1048576, 8192, 4096, true, true, true, { supportsTools: true, sourceUrl: 'https://aistudio.google.com/docs/deprecations#gemini-2.0-deprecated-models', verifiedAt: '2026-11-26', deprecatedReason: 'Shut down on 2026-06-01; use gemini-3.1-flash-lite.' }),
  model('gemini-3-pro-preview', 'Gemini 3 Pro Preview', 'google', 1048576, 65536, 8192, true, true, true, { supportsTools: true, reasoningMode: 'gemini-thinking-level', reasoningEfforts: ['low', 'high'], sourceUrl: 'https://aistudio.google.com/docs/deprecations#gemini-3-deprecated-models', verifiedAt: '2026-11-26', deprecatedReason: 'Shut down on 2026-03-09; use gemini-3.1-pro-preview.' }),
  model('gemini-3-flash-preview', 'Gemini 3 Flash Preview', 'google', 1048576, 65536, 8192, true, true, false, { supportsTools: true, reasoningMode: 'gemini-thinking-level', reasoningEfforts: ['minimal', 'low', 'medium', 'high'], sourceUrl: 'https://aistudio.google.com/docs/models/gemini-3-flash-preview', verifiedAt: '2026-11-26' }),
  model('gemini-2.5-pro', 'Gemini 2.5 Pro', 'google', 1048576, 65536, 8192, true, true, true, { supportsTools: true, reasoningMode: 'gemini-thinking-budget', reasoningEfforts: ['low', 'medium', 'high', 'xhigh'], sourceUrl: 'https://aistudio.google.com/docs/deprecations#gemini-2.5-pro-models', verifiedAt: '2026-11-26', deprecatedReason: 'Deprecated; access is limited to existing users. API requests automatically route to gemini-3.8-flash from 2026-12-01; update the model ID and thinking parameters before then.' }),
  model('gemini-2.5-flash', 'Gemini 2.5 Flash', 'google', 1048576, 65536, 8192, true, true, true, { supportsTools: true, reasoningMode: 'gemini-thinking-budget', reasoningEfforts: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'], sourceUrl: 'https://aistudio.google.com/docs/deprecations#gemini-2.5-flash-models', verifiedAt: '2026-11-26', deprecatedReason: 'Deprecated; access is limited to existing users. API requests automatically route to gemini-3.5-flash-lite from 2026-12-01; update the model ID and thinking parameters before then.' }),
  model('gemini-2.5-flash-lite', 'Gemini 2.5 Flash-Lite', 'google', 1048576, 65536, 4096, true, true, false, { supportsTools: true, reasoningMode: 'gemini-thinking-budget', reasoningEfforts: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'], sourceUrl: 'https://aistudio.google.com/docs/models/gemini-2.5-flash-lite', verifiedAt: '2026-11-26' }),
  // Reviewed 2026-11-01: Chat API specifies 384K = 393216; pricing confirms the served legacy Flash aliases.
  model('deepseek-flash', 'DeepSeek Flash', 'openai-compatible', 1000000, 393216, 8192, true, false, false, { supportsTools: true, reasoningMode: 'deepseek-thinking', reasoningEfforts: ['none', 'low', 'high', 'max'], sourceUrl: 'https://api-docs.deepseek.com/quick_start/pricing', verifiedAt: '2026-11-01' }),
  model('deepseek-v4-pro', 'DeepSeek V4 Pro', 'openai-compatible', 1000000, 393216, 8192, false, false, false, { supportsTools: true, reasoningMode: 'deepseek-thinking', reasoningEfforts: ['none', 'low', 'high', 'max'], sourceUrl: 'https://api-docs.deepseek.com/quick_start/pricing', verifiedAt: '2026-11-01' }),
  model('deepseek-v4-flash', 'DeepSeek V4 Flash', 'openai-compatible', 1000000, 393216, 8192, true, false, true, { supportsTools: true, reasoningMode: 'deepseek-thinking', reasoningEfforts: ['none', 'low', 'high', 'max'], sourceUrl: 'https://api-docs.deepseek.com/quick_start/pricing', verifiedAt: '2026-11-01', deprecatedReason: 'Retired; the legacy name is still accepted but now served by DeepSeek-V4.1-Flash. Use deepseek-flash.' }),
  model('deepseek-v4-flash-vision-exp', 'DeepSeek V4 Flash Vision (Experimental)', 'openai-compatible', 1000000, 393216, 8192, true, false, true, { supportsTools: true, reasoningMode: 'deepseek-thinking', reasoningEfforts: ['none', 'low', 'high', 'max'], sourceUrl: 'https://api-docs.deepseek.com/quick_start/pricing', verifiedAt: '2026-11-01', deprecatedReason: 'Retired; the legacy name is still accepted but now served by DeepSeek-V4.1-Flash. Use deepseek-flash.' }),
  model('deepseek-chat', 'DeepSeek Chat', 'openai-compatible', 1000000, 384000, 8192, false, false, true, { supportsTools: true, sourceUrl: 'https://api-docs.deepseek.com/updates', verifiedAt: '2026-08-26', deprecatedReason: 'Retired compatibility alias after 2026-07-24 15:59 UTC; use deepseek-flash.' }),
  model('deepseek-reasoner', 'DeepSeek Reasoner', 'openai-compatible', 1000000, 384000, 8192, false, false, true, { supportsTools: true, reasoningMode: 'deepseek-thinking', reasoningEfforts: ['high', 'xhigh'], sourceUrl: 'https://api-docs.deepseek.com/updates', verifiedAt: '2026-08-26', deprecatedReason: 'Retired compatibility alias after 2026-07-24 15:59 UTC; use deepseek-flash.' }),
  model('qwen3.7-max', 'Qwen3.7 Max', 'openai-compatible', 1000000, 65536, 8192, true, false, false, { supportsTools: true, reasoningMode: 'dashscope-thinking', reasoningEfforts: ['none', 'low', 'medium', 'high'], sourceUrl: 'https://help.aliyun.com/zh/model-studio/text-generation-model', verifiedAt: '2026-06-12' }),
  model('qwen3.7-plus', 'Qwen3.7 Plus', 'openai-compatible', 1000000, 65536, 8192, true, false, false, { supportsTools: true, reasoningMode: 'dashscope-thinking', reasoningEfforts: ['none', 'low', 'medium', 'high'], sourceUrl: 'https://help.aliyun.com/zh/model-studio/text-generation-model', verifiedAt: '2026-08-26' }),
  model('qwen4-max', 'Qwen4 Max', 'openai-compatible', 1000000, 262144, 8192, true, false, false, { supportsTools: true, reasoningMode: 'openai-effort', reasoningEfforts: ['none', 'low', 'high', 'xhigh'], sourceUrl: 'https://help.aliyun.com/zh/model-studio/qwen4-max', verifiedAt: '2026-11-26' }),
  model('qwen3.8-max', 'Qwen3.8 Max', 'openai-compatible', 1000000, 131072, 8192, true, false, false, { supportsTools: true, reasoningMode: 'dashscope-thinking', reasoningEfforts: ['none', 'low', 'medium', 'high'], sourceUrl: 'https://help.aliyun.com/zh/model-studio/text-generation-model', verifiedAt: '2026-11-26' }),
  model('qwen3.8-flash', 'Qwen3.8 Flash', 'openai-compatible', 1000000, 65536, 8192, true, false, false, { supportsTools: true, reasoningMode: 'dashscope-thinking', reasoningEfforts: ['none', 'low', 'medium', 'high'], sourceUrl: 'https://help.aliyun.com/zh/model-studio/text-generation-model', verifiedAt: '2026-09-19' }),
  model('qwen3.7-flash', 'Qwen3.7 Flash', 'openai-compatible', 1000000, 65536, 8192, true, false, false, { supportsTools: true, reasoningMode: 'dashscope-thinking', reasoningEfforts: ['none', 'low', 'medium', 'high'], sourceUrl: 'https://help.aliyun.com/zh/model-studio/text-generation-model', verifiedAt: '2026-08-26' }),
  model('qwen3.6-flash', 'Qwen3.6 Flash', 'openai-compatible', 1000000, 65536, 8192, true, false, false, { supportsTools: true, reasoningMode: 'dashscope-thinking', reasoningEfforts: ['none', 'low', 'medium', 'high'], sourceUrl: 'https://help.aliyun.com/zh/model-studio/text-generation-model', verifiedAt: '2026-06-12' }),
  model('qwen3.6-plus', 'Qwen3.6 Plus', 'openai-compatible', 1000000, 65536, 8192, false, false, false, { supportsTools: true, reasoningMode: 'dashscope-thinking', reasoningEfforts: ['none', 'low', 'medium', 'high'], sourceUrl: 'https://help.aliyun.com/zh/model-studio/text-generation-model', verifiedAt: '2026-06-12' }),
  model('qwen3.5-plus', 'Qwen3.5 Plus', 'openai-compatible', 1000000, 65536, 8192, false, false, false, { supportsTools: true, reasoningMode: 'dashscope-thinking', reasoningEfforts: ['none', 'low', 'medium', 'high'], sourceUrl: 'https://help.aliyun.com/zh/model-studio/text-generation-model', verifiedAt: '2026-06-12' }),
  model('qwen3.5-flash', 'Qwen3.5 Flash', 'openai-compatible', 1000000, 65536, 8192, false, false, false, { supportsTools: true, reasoningMode: 'dashscope-thinking', reasoningEfforts: ['none', 'low', 'medium', 'high'], sourceUrl: 'https://help.aliyun.com/zh/model-studio/text-generation-model', verifiedAt: '2026-06-12' }),
  model('kimi-k2.6', 'Kimi K2.6', 'openai-compatible', 262144, 32768, 32768, true, false, false, { supportsTools: true, reasoningMode: 'kimi-thinking', reasoningEfforts: ['none', 'high'], sourceUrl: 'https://platform.moonshot.ai/docs/api/models-overview', verifiedAt: '2026-08-26' }),
  model('kimi-k3.1-pro', 'Kimi K3.1 Pro', 'openai-compatible', 1048576, 1048576, 32768, true, false, false, { supportsTools: true, reasoningMode: 'openai-effort', reasoningEfforts: ['low', 'high', 'max'], sourceUrl: 'https://platform.kimi.ai/docs/guide/kimi-k3-1-pro-quickstart', verifiedAt: '2026-11-26' }),
  model('kimi-k3.1-pro-highspeed', 'Kimi K3.1 Pro Highspeed', 'openai-compatible', 1048576, 1048576, 32768, true, false, false, { supportsTools: true, reasoningMode: 'openai-effort', reasoningEfforts: ['low', 'high', 'max'], sourceUrl: 'https://platform.kimi.ai/docs/guide/kimi-k3-1-pro-quickstart', verifiedAt: '2026-11-26' }),
  model('kimi-k3', 'Kimi K3', 'openai-compatible', 1048576, 1048576, 32768, true, false, false, { supportsTools: true, reasoningMode: 'openai-effort', reasoningEfforts: ['low', 'high', 'max'], sourceUrl: 'https://platform.kimi.ai/docs/api/chat', verifiedAt: '2026-11-26' }),
  model('kimi-k2.7-code', 'Kimi K2.7 Code', 'openai-compatible', 262144, 32768, 32768, true, false, false, { supportsTools: true, reasoningMode: 'kimi-thinking', reasoningEfforts: ['high'], sourceUrl: 'https://platform.moonshot.ai/docs/api/models-overview', verifiedAt: '2026-08-26' }),
  model('kimi-k2.7-code-highspeed', 'Kimi K2.7 Code Highspeed', 'openai-compatible', 262144, 32768, 32768, true, false, false, { supportsTools: true, reasoningMode: 'kimi-thinking', reasoningEfforts: ['high'], sourceUrl: 'https://platform.moonshot.ai/docs/api/models-overview', verifiedAt: '2026-08-26' }),
  model('kimi-k2.5', 'Kimi K2.5', 'openai-compatible', 262144, 32768, 32768, true, false, true, { supportsTools: true, reasoningMode: 'kimi-thinking', reasoningEfforts: ['none', 'high'], sourceUrl: 'https://platform.kimi.ai/docs/models', verifiedAt: '2026-09-19', deprecatedReason: 'Officially discontinued on 2026-08-31 and no longer maintained or supported; use kimi-k3.' }),
  model('kimi-k2-turbo-preview', 'Kimi K2 Turbo Preview', 'openai-compatible', 262144, 32768, 32768, false, false, true, { supportsTools: true, reasoningMode: 'kimi-thinking', reasoningEfforts: ['none', 'high'], sourceUrl: 'https://platform.kimi.ai/docs/models', verifiedAt: '2026-06-12', deprecatedReason: 'Officially discontinued on 2026-05-25 and no longer maintained or supported; use kimi-k2.6.' }),
  model('moonshot-v1-8k', 'Moonshot V1 8K', 'openai-compatible', 8192, 8192, 2048, false, false, true, { supportsTools: true, sourceUrl: 'https://platform.kimi.ai/docs/models', verifiedAt: '2026-09-19', deprecatedReason: 'Officially discontinued on 2026-08-31 and no longer maintained or supported; use kimi-k3.' }),
  model('moonshot-v1-32k', 'Moonshot V1 32K', 'openai-compatible', 32768, 32768, 4096, false, false, true, { supportsTools: true, sourceUrl: 'https://platform.kimi.ai/docs/models', verifiedAt: '2026-09-19', deprecatedReason: 'Officially discontinued on 2026-08-31 and no longer maintained or supported; use kimi-k3.' }),
  model('moonshot-v1-128k', 'Moonshot V1 128K', 'openai-compatible', 131072, 65536, 8192, false, false, true, { supportsTools: true, sourceUrl: 'https://platform.kimi.ai/docs/models', verifiedAt: '2026-09-19', deprecatedReason: 'Officially discontinued on 2026-08-31 and no longer maintained or supported; use kimi-k3.' }),
  model('glm-5.1', 'GLM-5.1', 'openai-compatible', 200000, 128000, 8192, false, false, false, { sourceUrl: 'https://docs.bigmodel.cn/cn/guide/start/model-overview', verifiedAt: '2026-06-06' }),
  model('glm-5.3', 'GLM-5.3', 'openai-compatible', 1000000, 128000, 8192, false, false, false, { supportsTools: true, reasoningMode: 'dashscope-thinking', reasoningEfforts: ['none', 'low', 'medium', 'high'], sourceUrl: 'https://docs.bigmodel.cn/cn/guide/start/model-overview', verifiedAt: '2026-09-19' }),
  model('glm-5.3-flash', 'GLM-5.3 Flash', 'openai-compatible', 1000000, 128000, 8192, true, false, false, { supportsTools: true, sourceUrl: 'https://docs.bigmodel.cn/cn/guide/start/model-overview', verifiedAt: '2026-09-19' }),
  model('glm-5.3-flashx', 'GLM-5.3 FlashX', 'openai-compatible', 1000000, 128000, 8192, true, false, false, { supportsTools: true, sourceUrl: 'https://docs.bigmodel.cn/cn/guide/start/model-overview', verifiedAt: '2026-09-19' }),
  model('glm-5.2', 'GLM-5.2', 'openai-compatible', 1000000, 128000, 8192, false, false, false, { supportsTools: true, reasoningMode: 'dashscope-thinking', reasoningEfforts: ['none', 'low', 'medium', 'high'], sourceUrl: 'https://help.aliyun.com/zh/model-studio/text-generation-model', verifiedAt: '2026-08-26' }),
  model('glm-4.6', 'GLM-4.6', 'openai-compatible', 200000, 128000, 8192, false, false, false, { supportsTools: true, sourceUrl: 'https://docs.bigmodel.cn/cn/guide/start/model-overview', verifiedAt: '2026-08-26' }),
  model('glm-4.5-air', 'GLM-4.5 Air', 'openai-compatible', 128000, 96000, 8192, false, false, false, { supportsTools: true, sourceUrl: 'https://docs.bigmodel.cn/cn/guide/start/model-overview', verifiedAt: '2026-08-26' }),
  model('glm-4.5-airx', 'GLM-4.5 AirX', 'openai-compatible', 128000, 96000, 8192, false, false, false, { supportsTools: true, sourceUrl: 'https://docs.bigmodel.cn/cn/guide/start/model-overview', verifiedAt: '2026-08-26' }),
  model('glm-4.5-flash', 'GLM-4.5 Flash', 'openai-compatible', 128000, 96000, 8192, false, false, false, { supportsTools: true, sourceUrl: 'https://docs.bigmodel.cn/cn/guide/start/model-overview', verifiedAt: '2026-09-19' }),
  model('glm-4-long', 'GLM-4 Long', 'openai-compatible', 1000000, 4096, 2048, false, false, false, { supportsTools: true, sourceUrl: 'https://docs.bigmodel.cn/cn/guide/start/model-overview', verifiedAt: '2026-08-26' }),
  model('glm-5v-turbo', 'GLM-5V Turbo', 'openai-compatible', 200000, 128000, 8192, true, false, false, { supportsTools: true, sourceUrl: 'https://docs.bigmodel.cn/cn/guide/start/model-overview', verifiedAt: '2026-08-26' }),
  model('glm-4.6v', 'GLM-4.6V', 'openai-compatible', 128000, 32000, 8192, true, false, false, { supportsTools: true, sourceUrl: 'https://docs.bigmodel.cn/cn/guide/start/model-overview', verifiedAt: '2026-08-26' }),
  model('glm-4.6v-flash', 'GLM-4.6V Flash', 'openai-compatible', 128000, 32000, 8192, true, false, false, { supportsTools: true, sourceUrl: 'https://docs.bigmodel.cn/cn/guide/start/model-overview', verifiedAt: '2026-08-26' }),
  model('glm-4.1v-thinking-flashx', 'GLM-4.1V Thinking FlashX', 'openai-compatible', 65536, 16000, 4096, true, false, false, { sourceUrl: 'https://docs.bigmodel.cn/cn/guide/start/model-overview', verifiedAt: '2026-08-26' }),
  model('glm-4.1v-thinking-flash', 'GLM-4.1V Thinking Flash', 'openai-compatible', 65536, 16000, 4096, true, false, false, { sourceUrl: 'https://docs.bigmodel.cn/cn/guide/start/model-overview', verifiedAt: '2026-08-26' }),
  model('glm-4v-flash', 'GLM-4V Flash', 'openai-compatible', 16384, 1024, 1024, true, false, false, { sourceUrl: 'https://docs.bigmodel.cn/cn/guide/start/model-overview', verifiedAt: '2026-08-26' }),
  model('glm-4-flashx-250414', 'GLM-4 FlashX 250414', 'openai-compatible', 128000, 16000, 4096, false, false, false, { supportsTools: true, sourceUrl: 'https://docs.bigmodel.cn/cn/guide/start/model-overview', verifiedAt: '2026-09-19' }),
  model('glm-4-flash-250414', 'GLM-4 Flash 250414', 'openai-compatible', 128000, 16000, 4096, false, false, false, { supportsTools: true, sourceUrl: 'https://docs.bigmodel.cn/cn/guide/start/model-overview', verifiedAt: '2026-09-19' }),
  model('glm-ocr', 'GLM OCR', 'openai-compatible', 200000, 2048, 1024, true, true, false, { supportsTools: false, chatCompatible: false, sourceUrl: 'https://docs.bigmodel.cn/cn/guide/start/model-overview', verifiedAt: '2026-08-26' }),
  model('glm-5', 'GLM-5', 'openai-compatible', 200000, 128000, 8192, false, false, false, { sourceUrl: 'https://docs.bigmodel.cn/cn/guide/start/model-overview', verifiedAt: '2026-06-06' }),
  model('glm-5-turbo', 'GLM-5 Turbo', 'openai-compatible', 200000, 128000, 8192, false, false, false, { sourceUrl: 'https://docs.bigmodel.cn/cn/guide/start/model-overview', verifiedAt: '2026-06-06' }),
  model('glm-4.7', 'GLM-4.7', 'openai-compatible', 200000, 128000, 8192, false, false, false, { sourceUrl: 'https://docs.bigmodel.cn/cn/guide/start/model-overview', verifiedAt: '2026-06-06' }),
  model('glm-4.7-flashx', 'GLM-4.7 FlashX', 'openai-compatible', 200000, 128000, 8192, false, false, false, { sourceUrl: 'https://docs.bigmodel.cn/cn/guide/start/model-overview', verifiedAt: '2026-06-06' }),
  model('glm-4.7-flash', 'GLM-4.7 Flash', 'openai-compatible', 200000, 128000, 8192, false, false, false, { sourceUrl: 'https://docs.bigmodel.cn/cn/guide/start/model-overview', verifiedAt: '2026-06-06' }),
  model('MiniMax-M3.1-Flash', 'MiniMax M3.1 Flash', 'openai-compatible', 1000000, 524288, 131072, true, false, false, { supportsTools: true, reasoningMode: 'openai-effort', reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'], sourceUrl: 'https://platform.minimax.io/docs/api-reference/text-openai-api', verifiedAt: '2026-11-26' }),
  model('MiniMax-M3', 'MiniMax M3', 'openai-compatible', 1000000, 524288, 131072, true, false, false, { supportsTools: true, reasoningMode: 'minimax-thinking', reasoningEfforts: ['none', 'high'], sourceUrl: 'https://platform.minimax.io/docs/guides/models-intro', verifiedAt: '2026-08-26' }),
  model('MiniMax-M2.7', 'MiniMax M2.7', 'openai-compatible', 1000000, 204800, 65536, false, false, false, { supportsTools: true, sourceUrl: 'https://platform.minimax.io/docs/api-reference/text/api/openapi-chat-openai.json', verifiedAt: '2026-06-11' }),
  model('MiniMax-M2.7-highspeed', 'MiniMax M2.7 Highspeed', 'openai-compatible', 1000000, 204800, 65536, false, false, false, { supportsTools: true, sourceUrl: 'https://platform.minimax.io/docs/api-reference/text/api/openapi-chat-openai.json', verifiedAt: '2026-06-11' }),
  model('MiniMax-M2.5', 'MiniMax M2.5', 'openai-compatible', 204800, 204800, 65536, false, false, false, { supportsTools: true, sourceUrl: 'https://platform.minimax.io/docs/api-reference/text/api/openapi-chat-openai.json', verifiedAt: '2026-06-11' }),
  model('MiniMax-M2.5-highspeed', 'MiniMax M2.5 Highspeed', 'openai-compatible', 204800, 204800, 65536, false, false, false, { supportsTools: true, sourceUrl: 'https://platform.minimax.io/docs/api-reference/text/api/openapi-chat-openai.json', verifiedAt: '2026-06-11' }),
  model('MiniMax-M2', 'MiniMax M2', 'openai-compatible', 204800, 204800, 65536, false, false, false, { supportsTools: true, sourceUrl: 'https://platform.minimax.io/docs/api-reference/text/api/openapi-chat-openai.json', verifiedAt: '2026-06-11' }),
  model('MiniMax-M2.1', 'MiniMax M2.1', 'openai-compatible', 204800, 204800, 65536, false, false, false, { supportsTools: true, sourceUrl: 'https://platform.minimax.io/docs/api-reference/text/api/openapi-chat-openai.json', verifiedAt: '2026-06-11' }),
  model('MiniMax-M2.1-highspeed', 'MiniMax M2.1 Highspeed', 'openai-compatible', 204800, 204800, 65536, false, false, false, { supportsTools: true, sourceUrl: 'https://platform.minimax.io/docs/api-reference/text/api/openapi-chat-openai.json', verifiedAt: '2026-06-11' }),
  // No separate text output limit; the context window supplies the upper bound.
  model('grok-4.7', 'Grok 4.7', 'openai-compatible', 500000, 500000, 8192, true, false, false, { supportsTools: true, preferredEndpoint: 'responses', reasoningMode: 'xai-reasoning-effort', reasoningEfforts: ['low', 'medium', 'high', 'xhigh'], sourceUrl: 'https://docs.x.ai/developers/grok-4-7', verifiedAt: '2026-11-26' }),
  model('grok-4.3', 'Grok 4.3', 'openai-compatible', 1000000, 1000000, 8192, true, false, false, { supportsTools: true, preferredEndpoint: 'responses', reasoningMode: 'xai-reasoning-effort', reasoningEfforts: ['none', 'low', 'medium', 'high'], sourceUrl: 'https://docs.x.ai/developers/models', verifiedAt: '2026-08-26' }),
  model('grok-4.6', 'Grok 4.6', 'openai-compatible', 500000, 128000, 8192, true, false, false, { supportsTools: true, preferredEndpoint: 'responses', reasoningMode: 'xai-reasoning-effort', reasoningEfforts: ['low', 'medium', 'high', 'xhigh'], sourceUrl: 'https://docs.x.ai/developers/models/grok-4.6', verifiedAt: '2026-08-26' }),
  model('grok-4.5', 'Grok 4.5', 'openai-compatible', 500000, 128000, 8192, true, false, false, { supportsTools: true, preferredEndpoint: 'responses', reasoningMode: 'xai-reasoning-effort', reasoningEfforts: ['low', 'medium', 'high', 'xhigh'], sourceUrl: 'https://docs.x.ai/developers/models/grok-4.5', verifiedAt: '2026-08-26' }),
  model('grok-4.20', 'Grok 4.20', 'openai-compatible', 1000000, 1000000, 8192, true, false, false, { supportsTools: true, preferredEndpoint: 'responses', reasoningMode: 'xai-reasoning-effort', reasoningEfforts: ['none', 'low', 'medium', 'high'], sourceUrl: 'https://docs.x.ai/developers/models/grok-4.20-beta-0309-reasoning', verifiedAt: '2026-06-12' }),
  model('grok-4.20-0309-reasoning-console', 'Grok 4.20 0309 Reasoning Console', 'openai-compatible', 1000000, 1000000, 8192, true, false, false, { supportsTools: true, preferredEndpoint: 'responses', reasoningMode: 'xai-reasoning-effort', reasoningEfforts: ['none', 'low', 'medium', 'high'], sourceUrl: 'https://docs.x.ai/developers/models/grok-4.20-beta-0309-reasoning', verifiedAt: '2026-06-12' }),
  model('grok-4.20-multi-agent', 'Grok 4.20 Multi-Agent', 'openai-compatible', 1000000, 1000000, 8192, true, false, false, { supportsTools: true, preferredEndpoint: 'responses', reasoningMode: 'xai-reasoning-effort', reasoningEfforts: ['low', 'medium', 'high', 'xhigh'], sourceUrl: 'https://docs.x.ai/developers/model-capabilities/text/multi-agent', verifiedAt: '2026-06-12' }),
  model('grok-4.20-multi-agent-console', 'Grok 4.20 Multi-Agent Console', 'openai-compatible', 1000000, 1000000, 8192, true, false, false, { supportsTools: true, preferredEndpoint: 'responses', reasoningMode: 'xai-reasoning-effort', reasoningEfforts: ['low', 'medium', 'high', 'xhigh'], sourceUrl: 'https://docs.x.ai/developers/model-capabilities/text/multi-agent', verifiedAt: '2026-06-12' }),
  model('grok-4.20-multi-agent-high', 'Grok 4.20 Multi-Agent High', 'openai-compatible', 1000000, 1000000, 8192, true, false, false, { supportsTools: true, preferredEndpoint: 'responses', reasoningMode: 'xai-reasoning-effort', reasoningEfforts: ['high'], sourceUrl: 'https://docs.x.ai/developers/model-capabilities/text/multi-agent', verifiedAt: '2026-06-12' }),
  model('grok-4.20-multi-agent-xhigh', 'Grok 4.20 Multi-Agent XHigh', 'openai-compatible', 1000000, 1000000, 8192, true, false, false, { supportsTools: true, preferredEndpoint: 'responses', reasoningMode: 'xai-reasoning-effort', reasoningEfforts: ['xhigh'], sourceUrl: 'https://docs.x.ai/developers/model-capabilities/text/multi-agent', verifiedAt: '2026-06-12' }),
  model('grok-4.20-non-reasoning', 'Grok 4.20 Non-Reasoning', 'openai-compatible', 1000000, 1000000, 8192, true, false, false, { supportsTools: true, preferredEndpoint: 'responses', sourceUrl: 'https://docs.x.ai/developers/models/grok-4.20-0309-non-reasoning', verifiedAt: '2026-06-12' }),
  model('grok-build-0.1', 'Grok Build 0.1', 'openai-compatible', 256000, 256000, 8192, false, false, false, { supportsTools: true, sourceUrl: 'https://docs.x.ai/developers/models', verifiedAt: '2026-06-11' }),
  model('grok-code-fast-1', 'Grok Code Fast 1', 'openai-compatible', 256000, 256000, 8192, true, false, false, { supportsTools: true, preferredEndpoint: 'responses', reasoningMode: 'xai-reasoning-effort', reasoningEfforts: ['low', 'medium', 'high'], sourceUrl: 'https://docs.x.ai/developers/models/grok-code-fast-1', verifiedAt: '2026-08-26' }),
  model('grok-4.1', 'Grok 4.1', 'openai-compatible', 1000000, 1000000, 8192, true, false, true, { supportsTools: true, sourceUrl: 'https://docs.x.ai/developers/migration/may-15-retirement', verifiedAt: '2026-06-11', deprecatedReason: 'Not listed as a current public xAI API model; use grok-4.3. Retired Grok 4.1 fast slugs redirect to Grok 4.3 after 2026-05-15.' }),
  model('grok-4', 'Grok 4', 'openai-compatible', 1000000, 1000000, 8192, true, false, true, { supportsTools: true, sourceUrl: 'https://docs.x.ai/developers/migration/may-15-retirement', verifiedAt: '2026-06-11', deprecatedReason: 'Earlier Grok 4 API slugs are retired or redirected to Grok 4.3 after 2026-05-15; use grok-4.3 for current conversations.' }),
  model('gpt-oss-120b', 'GPT OSS 120B', 'openai-compatible', 131000, 40000, 8192, false, false, false, { supportsTools: true, reasoningMode: 'cerebras-reasoning-effort', reasoningEfforts: ['low', 'medium', 'high'], sourceUrl: 'https://inference-docs.cerebras.ai/models/overview', verifiedAt: '2026-09-19' }),
  model('qwen-3.8-27b', 'Qwen 3.8 27B', 'openai-compatible', 131000, 40000, 8192, false, false, false, { supportsTools: true, reasoningMode: 'cerebras-reasoning-effort', reasoningEfforts: ['none', 'low', 'medium', 'high'], sourceUrl: 'https://inference-docs.cerebras.ai/models/overview', verifiedAt: '2026-09-19' }),
  model('zai-glm-4.7', 'Z.ai GLM 4.7', 'openai-compatible', 131000, 40000, 8192, false, false, true, { supportsTools: true, reasoningMode: 'cerebras-reasoning-effort', reasoningEfforts: ['none'], sourceUrl: 'https://inference-docs.cerebras.ai/models/zai-glm-47.md', verifiedAt: '2026-08-26', deprecatedReason: 'Cerebras documents deprecation on 2026-08-17; use gemma-4-31b or a current Z.ai hosted endpoint.' }),
  model('gemma-4-31b', 'Gemma 4 31B', 'openai-compatible', 131000, 40000, 8192, true, false, false, { supportsTools: true, reasoningMode: 'cerebras-reasoning-effort', reasoningEfforts: ['low', 'medium', 'high'], sourceUrl: 'https://inference-docs.cerebras.ai/models/gemma-4-31b', verifiedAt: '2026-08-26' }),
  model('command-a-plus-05-2026', 'Command A+', 'openai-compatible', 128000, 64000, 8192, true, false, false, { supportsTools: true, reasoningMode: 'cohere-reasoning-effort', reasoningEfforts: ['none', 'high'], sourceUrl: 'https://docs.cohere.com/v2/docs/models', verifiedAt: '2026-06-21' }),
  model('command-a-03-2025', 'Command A', 'openai-compatible', 256000, 8192, 4096, false, false, false, { supportsTools: true, sourceUrl: 'https://docs.cohere.com/v2/docs/models', verifiedAt: '2026-09-19' }),
  model('command-a-reasoning-08-2025', 'Command A Reasoning', 'openai-compatible', 256000, 32768, 8192, false, false, false, { supportsTools: true, reasoningMode: 'cohere-reasoning-effort', reasoningEfforts: ['none', 'high'], sourceUrl: 'https://docs.cohere.com/v2/docs/models', verifiedAt: '2026-08-26' }),
  model('command-a-vision-07-2025', 'Command A Vision', 'openai-compatible', 128000, 8192, 4096, true, false, false, { supportsTools: true, sourceUrl: 'https://docs.cohere.com/v2/docs/models', verifiedAt: '2026-08-26' }),
  model('command-a-translate-08-2025', 'Command A Translate', 'openai-compatible', 8192, 8192, 4096, false, false, false, { supportsTools: true, sourceUrl: 'https://docs.cohere.com/v2/docs/models', verifiedAt: '2026-08-26' }),
  model('command-r7b-12-2024', 'Command R7B', 'openai-compatible', 128000, 4096, 2048, false, false, false, { supportsTools: true, sourceUrl: 'https://docs.cohere.com/v2/docs/models', verifiedAt: '2026-08-26' }),
  model('command-r-08-2024', 'Command R 08-2024', 'openai-compatible', 128000, 4096, 2048, false, false, false, { supportsTools: true, sourceUrl: 'https://docs.cohere.com/v2/docs/models', verifiedAt: '2026-09-19' }),
  model('command-r-plus-08-2024', 'Command R+ 08-2024', 'openai-compatible', 128000, 4096, 2048, false, false, false, { supportsTools: true, sourceUrl: 'https://docs.cohere.com/v2/docs/models', verifiedAt: '2026-08-26' }),
  model('command-r-plus-04-2024', 'Command R+ 04-2024', 'openai-compatible', 128000, 4096, 2048, false, false, true, { supportsTools: true, sourceUrl: 'https://docs.cohere.com/v2/docs/models', verifiedAt: '2026-08-26', deprecatedReason: 'Cohere marks this model deprecated; use command-r-plus-08-2024.' }),
  model('command-r', 'Command R', 'openai-compatible', 128000, 4096, 2048, false, false, true, { supportsTools: true, sourceUrl: 'https://docs.cohere.com/v2/docs/models', verifiedAt: '2026-08-26', deprecatedReason: 'Cohere marks this alias deprecated; use command-r-08-2024.' }),
  model('sonar', 'Sonar', 'openai-compatible', 128000, 128000, 4096, true, true, false, { sourceUrl: 'https://docs.perplexity.ai/docs/sonar/models/sonar', verifiedAt: '2026-06-21' }),
  model('sonar-pro', 'Sonar Pro', 'openai-compatible', 200000, 128000, 8192, true, true, false, { sourceUrl: 'https://docs.perplexity.ai/docs/sonar/models/sonar-pro', verifiedAt: '2026-06-21' }),
  model('sonar-reasoning-pro', 'Sonar Reasoning Pro', 'openai-compatible', 128000, 128000, 8192, true, true, false, { reasoningMode: 'perplexity-reasoning-effort', reasoningEfforts: ['minimal', 'low', 'medium', 'high'], sourceUrl: 'https://docs.perplexity.ai/docs/sonar/models/sonar-reasoning-pro', verifiedAt: '2026-06-21' }),
  model('sonar-deep-research', 'Sonar Deep Research', 'openai-compatible', 128000, 128000, 8192, true, true, false, { reasoningMode: 'perplexity-reasoning-effort', reasoningEfforts: ['minimal', 'low', 'medium', 'high'], sourceUrl: 'https://docs.perplexity.ai/docs/sonar/models/sonar-deep-research', verifiedAt: '2026-06-21' }),
  // Reviewed 2026-11-10: V2.6 supports multimodal input; V2.5 chat IDs retired on October 21.
  model('mimo-v2.6-pro', 'MiMo V2.6 Pro', 'xiaomi-mimo', 1048576, 131072, 131072, true, false, false, { supportsTools: true, defaultTemperature: 1, maxTemperature: 1.5, sourceUrl: 'https://mimo.mi.com/docs/en-US/quick-start/summary/model', verifiedAt: '2026-11-10' }),
  model('mimo-v2.6-flash', 'MiMo V2.6 Flash', 'xiaomi-mimo', 1048576, 131072, 131072, true, false, false, { supportsTools: true, defaultTemperature: 1, maxTemperature: 1.5, sourceUrl: 'https://mimo.mi.com/docs/en-US/quick-start/summary/model', verifiedAt: '2026-11-10' }),
  model('mimo-v2.6-pro-ultraspeed', 'MiMo V2.6 Pro Ultraspeed', 'xiaomi-mimo', 1048576, 131072, 131072, true, false, false, { supportsTools: true, defaultTemperature: 1, maxTemperature: 1.5, sourceUrl: 'https://mimo.mi.com/docs/en-US/quick-start/summary/model', verifiedAt: '2026-11-10' }),
  model('mimo-v2.5-pro', 'MiMo V2.5 Pro', 'xiaomi-mimo', 1048576, 131072, 131072, false, false, true, { supportsTools: true, defaultTemperature: 1, maxTemperature: 1.5, sourceUrl: 'https://mimo.mi.com/docs/en-US/updates/deprecate', verifiedAt: '2026-11-10', deprecatedReason: 'Retired on 2026-10-21; use mimo-v2.6-pro.' }),
  model('mimo-v2.5', 'MiMo V2.5', 'xiaomi-mimo', 1048576, 131072, 32768, true, false, true, { supportsTools: true, defaultTemperature: 1, maxTemperature: 1.5, sourceUrl: 'https://mimo.mi.com/docs/en-US/updates/deprecate', verifiedAt: '2026-11-10', deprecatedReason: 'Retired on 2026-10-21; use mimo-v2.6-flash.' }),
  model('mimo-v2-pro', 'MiMo V2 Pro', 'xiaomi-mimo', 1048576, 131072, 131072, false, false, true, { supportsTools: true, defaultTemperature: 1, maxTemperature: 1.5, sourceUrl: 'https://mimo.mi.com/docs/en-US/quick-start/summary/model', verifiedAt: '2026-11-10', deprecatedReason: 'Retired on 2026-06-30; use mimo-v2.6-pro.' }),
  model('mimo-v2-omni', 'MiMo V2 Omni', 'xiaomi-mimo', 262144, 131072, 32768, true, false, true, { supportsTools: true, defaultTemperature: 1, maxTemperature: 1.5, sourceUrl: 'https://mimo.mi.com/docs/en-US/quick-start/summary/model', verifiedAt: '2026-11-10', deprecatedReason: 'Retired on 2026-06-30; use mimo-v2.6-flash.' }),
  model('mimo-v2-flash', 'MiMo V2 Flash', 'xiaomi-mimo', 262144, 65536, 65536, false, false, true, { supportsTools: true, defaultTemperature: 0.3, maxTemperature: 1.5, sourceUrl: 'https://mimo.mi.com/docs/en-US/quick-start/summary/model', verifiedAt: '2026-11-10', deprecatedReason: 'Retired on 2026-06-30; use mimo-v2.6-flash or mimo-v2.6-pro.' }),
  model('mimo-v2.5-tts', 'MiMo V2.5 TTS', 'xiaomi-mimo', 8192, 8192, 2048, false, false, false, { chatCompatible: false, sourceUrl: 'https://platform.xiaomimimo.com/docs/en-US/quick-start/model', verifiedAt: '2026-06-02' }),
  model('mimo-v2.5-tts-voiceclone', 'MiMo V2.5 TTS VoiceClone', 'xiaomi-mimo', 8192, 8192, 2048, false, false, false, { chatCompatible: false, sourceUrl: 'https://platform.xiaomimimo.com/docs/en-US/quick-start/model', verifiedAt: '2026-06-02' }),
  model('mimo-v2.5-tts-voicedesign', 'MiMo V2.5 TTS VoiceDesign', 'xiaomi-mimo', 8192, 8192, 2048, false, false, false, { chatCompatible: false, sourceUrl: 'https://platform.xiaomimimo.com/docs/en-US/quick-start/model', verifiedAt: '2026-06-02' }),
  model('mimo-v2.5-asr', 'MiMo V2.5 ASR', 'xiaomi-mimo', 8192, 2048, 2048, false, false, false, { chatCompatible: false, sourceUrl: 'https://platform.xiaomimimo.com/docs/en-US/quick-start/model', verifiedAt: '2026-06-02' }),
  model('mimo-v2-tts', 'MiMo V2 TTS', 'xiaomi-mimo', 8192, 8192, 2048, false, false, true, { chatCompatible: false, sourceUrl: 'https://mimo.mi.com/docs/en-US/quick-start/summary/model', verifiedAt: '2026-08-26', deprecatedReason: 'Officially deprecated on 2026-06-30; migrate to mimo-v2.5-tts.' }),
]

export function getModelName(modelId: string): string {
  return getModelConfig(modelId).name
}

export function getProviderModels(providerType: ProviderType): AIModel[] {
  return DEFAULT_MODELS.filter((model) => model.provider === providerType)
}

/** Pass the provider context to resolve deployment overrides; arrays retain catalog-only compatibility. */
export function getModelConfig(modelId: string, providerType?: ProviderType, models: AIModel[] | ProviderModelConfigurationContext | null = [], modelName?: string): AIModel {
  const context = Array.isArray(models) ? undefined : models
  const modelConfigs = Array.isArray(models) ? models : context?.modelConfigs
  return resolveModelConfig(modelId, providerType, modelConfigs?.find(item => item.id === modelId), context, modelName)
}

/** Use the first exact stored match, as in a single-model lookup. */
export function createProviderModelConfigResolver(provider: ProviderModelConfigurationContext & { type: ProviderType }) {
  const configs = new Map<string, AIModel>()
  for (const config of provider.modelConfigs ?? []) {
    const id = config.id
    if (!configs.has(id)) configs.set(id, config)
  }
  return (modelId: string): AIModel => resolveModelConfig(modelId, provider.type, configs.get(modelId), provider)
}

function resolveModelConfig(modelId: string, providerType: ProviderType | undefined, remoteExact: AIModel | undefined,
  context?: ProviderModelConfigurationContext | null, modelName?: string): AIModel {
  const base = getCatalogModelConfig(modelId, providerType, remoteExact, modelName)
  return context ? applyModelDeploymentConfiguration(applyModelsDevReference(base, context), context) : base
}

const officialReferenceDocHosts: Record<string, readonly string[]> = {
  openai: ['developers.openai.com', 'platform.openai.com'],
  anthropic: ['platform.claude.com', 'docs.anthropic.com', 'github.com'],
  google: ['aistudio.google.com', 'ai.google.dev'],
  deepseek: ['api-docs.deepseek.com'],
  'alibaba-cn': ['help.aliyun.com'], alibaba: ['www.alibabacloud.com'],
  moonshotai: ['platform.kimi.ai', 'platform.moonshot.ai'],
  'moonshotai-cn': ['platform.kimi.ai', 'platform.moonshot.cn'],
  zhipuai: ['docs.bigmodel.cn'], zai: ['docs.z.ai'],
  minimax: ['platform.minimax.io'], 'minimax-cn': ['platform.minimaxi.com'],
  xai: ['docs.x.ai'], perplexity: ['docs.perplexity.ai'], cohere: ['docs.cohere.com'],
  cerebras: ['inference-docs.cerebras.ai'],
  xiaomi: ['mimo.mi.com', 'platform.xiaomimimo.com'],
  'xiaomi-token-plan-cn': ['mimo.mi.com', 'platform.xiaomimimo.com'],
  'xiaomi-token-plan-sgp': ['mimo.mi.com', 'platform.xiaomimimo.com'],
  'xiaomi-token-plan-ams': ['mimo.mi.com', 'platform.xiaomimimo.com'],
}

function applyModelsDevReference(base: AIModel, context: ProviderModelConfigurationContext): AIModel {
  const providerId = modelsDevProviderId(context, base.provider)
  const reference = providerId ? getModelsDevReference(providerId, base.id) : undefined
  if (!providerId || !reference) return base
  const official = DEFAULT_MODELS.find(model => model.id === base.id)
  const values = { ...reference.values }
  // The API declares effort values, not the request protocol. Keep an existing
  // wire mode; only native vendors have an unambiguous mode for new entries.
  if (reference.effortOptions?.length && values.reasoningMode !== 'none') {
    const mode = base.reasoningMode && base.reasoningMode !== 'none'
      && !['inferred', 'unknown'].includes(base.fieldEvidence?.reasoningMode?.source ?? 'unknown') ? base.reasoningMode
      : providerId === 'openai' && base.provider === 'openai' ? 'openai-effort'
        : providerId === 'anthropic' && base.provider === 'anthropic' ? 'anthropic-thinking'
          : providerId === 'google' && base.provider === 'google' ? 'gemini-thinking-level' : undefined
    if (mode) { values.reasoningMode = mode; values.reasoningEfforts = reference.effortOptions }
  }
  const result: AIModel = { ...base, fieldEvidence: { ...base.fieldEvidence } }
  for (const field of MODEL_DEPLOYMENT_FIELDS) {
    const value = values[field]
    if (value === undefined || modelFieldIsDeploymentDeclared(base, field)) continue
    const evidence = official?.fieldEvidence?.[field]
    let officialField = false
    if (evidence?.source === 'catalog' && evidence.sourceUrl && evidence.verifiedAt) {
      try { officialField = officialReferenceDocHosts[providerId]?.includes(new URL(evidence.sourceUrl).hostname) === true } catch { /* Invalid sources are not authoritative. */ }
    }
    if (officialField) {
      // Discovery snapshots contain inherited defaults, too. Resolve those
      // against today's official catalog rather than freezing a stale value.
      Object.assign(result, { [field]: official![field] })
      result.fieldEvidence![field] = evidence
      if (field === 'maxOutputTokens') result.outputTokenLimit = official!.outputTokenLimit
      continue
    }
    Object.assign(result, { [field]: Array.isArray(value) ? [...value] : value })
    result.fieldEvidence![field] = { source: 'models.dev', sourceUrl: `https://models.dev/providers/${providerId}`,
      ...(reference.updatedAt ? { verifiedAt: reference.updatedAt } : {}) }
    if (field === 'maxOutputTokens') result.outputTokenLimit = { tokens: value as number, source: 'models.dev' }
  }
  if (base.source === 'inferred' && reference.name) result.name = reference.name
  result.maxTokens = result.contextWindow
  result.maxOutputTokens = Math.min(result.maxOutputTokens, result.contextWindow)
  result.defaultMaxTokens = Math.min(result.defaultMaxTokens, result.maxOutputTokens)
  if (result.reasoningMode === 'none') { result.reasoningEfforts = []; result.reasoningEffortWireValues = undefined }
  return result
}

function getCatalogModelConfig(modelId: string, providerType: ProviderType | undefined, remoteExact: AIModel | undefined, modelName?: string): AIModel {
  if (remoteExact) return mergeKnownModelDefaults(modelId, providerType, remoteExact)

  const known = findKnownModel(modelId, modelName)
  if (known) {
    const prefix = modelId.includes('/') ? `${titleCase(modelId.split('/')[0])} / ` : ''
    return { ...known, id: modelId, name: `${prefix}${known.name}`, provider: providerType ?? known.provider }
  }

  return inferModelConfig(modelId, providerType ?? 'openai-compatible')
}

export function mergeModelConfig(modelId: string, providerType: ProviderType, remote?: Partial<AIModel>): AIModel {
  const base = getModelConfig(modelId, providerType, [], remote?.name)
  const contextWindow = remote?.contextWindow ?? base.contextWindow
  const maxOutputTokens = Math.min(remote?.maxOutputTokens ?? base.maxOutputTokens, contextWindow)
  const defaultMaxTokens = Math.min(remote?.defaultMaxTokens ?? base.defaultMaxTokens, maxOutputTokens)
  return {
    ...base,
    ...remote,
    id: modelId,
    name: remote?.name || base.name,
    provider: providerType,
    contextWindow,
    maxTokens: contextWindow,
    maxOutputTokens,
    // Do not promote legacy/display maxOutputTokens to evidence: it may have
    // been inferred or clamped against an inferred context window.
    outputTokenLimit: remote?.outputTokenLimit ?? base.outputTokenLimit,
    fieldEvidence: { ...base.fieldEvidence, ...Object.fromEntries(MODEL_DEPLOYMENT_FIELDS
      .filter(field => remote?.[field] !== undefined && field !== 'maxOutputTokens')
      .map(field => [field, { source: 'provider' } satisfies ModelFieldEvidence])),
      ...(remote?.outputTokenLimit?.source === 'provider' ? { maxOutputTokens: { source: 'provider' as const } } : {}),
      ...remote?.fieldEvidence },
    defaultMaxTokens,
    defaultTemperature: remote?.defaultTemperature ?? base.defaultTemperature,
    maxTemperature: remote?.maxTemperature ?? base.maxTemperature,
    supportsVision: remote?.supportsVision ?? base.supportsVision,
    supportsFiles: remote?.supportsFiles ?? base.supportsFiles,
    supportsTools: remote?.supportsTools !== undefined ? remote.supportsTools : base.supportsTools,
    supportsStreaming: remote?.supportsStreaming ?? base.supportsStreaming,
    preferredEndpoint: remote?.preferredEndpoint ?? base.preferredEndpoint,
    chatCompatible: remote?.chatCompatible ?? base.chatCompatible,
    source: remote?.source ?? 'remote',
  }
}

export function sortModelConfigs(models: AIModel[], providerType: ProviderType): AIModel[] {
  const knownOrder = getProviderModels(providerType).map((item) => item.id)
  return [...models].sort((a, b) => {
    const aIndex = knownOrder.indexOf(findKnownModel(a.id, a.name)?.id ?? '')
    const bIndex = knownOrder.indexOf(findKnownModel(b.id, b.name)?.id ?? '')
    if (aIndex >= 0 && bIndex >= 0) return aIndex - bIndex
    if (aIndex >= 0) return -1
    if (bIndex >= 0) return 1
    return a.name.localeCompare(b.name)
  })
}

function mergeKnownModelDefaults(modelId: string, providerType: ProviderType | undefined, remote: AIModel): AIModel {
  const known = findKnownModel(modelId, remote.name)
  if (!known) return { ...remote, id: modelId, provider: providerType ?? remote.provider }
  const hasRemoteField = (key: keyof AIModel) => Object.prototype.hasOwnProperty.call(remote, key)
  // Stored discovery snapshots carry the catalog date they inherited. A newer
  // official deprecation must not disappear behind that stale snapshot.
  const newerOfficialDeprecation = known.deprecated === true && known.provider !== 'openai-compatible' &&
    (providerType ?? remote.provider) === known.provider && !!known.verifiedAt &&
    known.verifiedAt > (remote.verifiedAt ?? '')
  // Deprecated Google IDs may now route to a different model. Old discovery
  // snapshots must not restore controls rejected by the replacement (3.7 minimal).
  const newerGoogleReasoning = newerOfficialDeprecation && known.provider === 'google'

  return {
    ...known,
    ...remote,
    id: modelId,
    provider: providerType ?? remote.provider,
    outputTokenLimit: remote.outputTokenLimit ?? known.outputTokenLimit,
    fieldEvidence: { ...known.fieldEvidence, ...remote.fieldEvidence },
    preferredEndpoint: hasRemoteField('preferredEndpoint') ? remote.preferredEndpoint : known.preferredEndpoint,
    reasoningMode: newerGoogleReasoning ? known.reasoningMode : hasRemoteField('reasoningMode') ? remote.reasoningMode
      : hasRemoteField('reasoningEfforts') && !remote.reasoningEfforts?.length ? undefined : known.reasoningMode,
    reasoningEfforts: newerGoogleReasoning ? known.reasoningEfforts : hasRemoteField('reasoningEfforts') ? remote.reasoningEfforts : known.reasoningEfforts,
    sourceUrl: remote.sourceUrl ?? known.sourceUrl,
    verifiedAt: remote.verifiedAt ?? known.verifiedAt,
    deprecated: newerOfficialDeprecation ? true : remote.deprecated ?? known.deprecated,
    deprecatedReason: newerOfficialDeprecation ? known.deprecatedReason : remote.deprecatedReason ?? known.deprecatedReason,
    supportsTools: remote.supportsTools !== undefined ? remote.supportsTools : known.supportsTools,
    supportsStreaming: remote.supportsStreaming ?? known.supportsStreaming,
    chatCompatible: remote.chatCompatible ?? known.chatCompatible,
  }
}

function model(
  id: string,
  name: string,
  provider: ProviderType,
  contextWindow: number,
  maxOutputTokens: number,
  defaultMaxTokens: number,
  supportsVision: boolean,
  supportsFiles: boolean,
  deprecated = false,
  options: Partial<AIModel> = {}
): AIModel {
  return {
    id,
    name,
    provider,
    contextWindow,
    maxTokens: contextWindow,
    maxOutputTokens,
    outputTokenLimit: { tokens: maxOutputTokens, source: 'catalog' },
    defaultMaxTokens,
    supportsVision,
    supportsFiles,
    source: 'built-in',
    deprecated,
    ...options,
    fieldEvidence: Object.fromEntries(MODEL_DEPLOYMENT_FIELDS.filter(field =>
      (field === 'contextWindow' || field === 'maxOutputTokens' || field === 'supportsVision' || field === 'supportsFiles')
      || options[field] !== undefined).map(field => [field, { source: 'catalog',
      ...(options.sourceUrl ? { sourceUrl: options.sourceUrl } : {}),
      ...(options.verifiedAt ? { verifiedAt: options.verifiedAt } : {}) } satisfies ModelFieldEvidence])),
  }
}

const KNOWN_MODEL_LOOKUP_CACHE_LIMIT = 2048
const knownModelLookupCache = new Map<string, AIModel | undefined>()
const knownModelIndex = createKnownModelIndex(DEFAULT_MODELS)

function createKnownModelIndex(models: readonly AIModel[]) {
  const exact = new Map<string, AIModel>()
  const normalized = new Map<string, AIModel>()
  const aliases = []
  for (const model of models) {
    const exactId = model.id.toLowerCase()
    const normalizedId = normalizeModelId(model.id)
    // Keep the first catalog entry when keys collide.
    if (!exact.has(exactId)) exact.set(exactId, model)
    if (!normalized.has(normalizedId)) normalized.set(normalizedId, model)
    const keys = [model.id, model.name].map(modelAliasMatchKey).filter(Boolean)
      .map(key => ({ key, prefix: `${key}-` }))
    aliases.push({ model, keys })
  }
  return { exact, normalized, aliases }
}

function findKnownModel(modelId: string, modelName?: string): AIModel | undefined {
  const key = JSON.stringify([modelId, modelName ?? null])
  if (knownModelLookupCache.has(key)) return knownModelLookupCache.get(key)
  const result = resolveKnownModel(modelId, modelName)
  if (knownModelLookupCache.size >= KNOWN_MODEL_LOOKUP_CACHE_LIMIT) {
    knownModelLookupCache.delete(knownModelLookupCache.keys().next().value!)
  }
  knownModelLookupCache.set(key, result)
  return result
}

function resolveKnownModel(modelId: string, modelName?: string): AIModel | undefined {
  const exact = knownModelIndex.exact.get(modelId.trim().toLowerCase())
  if (exact) return exact

  const direct = knownModelIndex.normalized.get(normalizeModelId(modelId))
  if (direct) return direct

  const normalizedName = modelName ? normalizeModelId(modelName) : undefined
  const namedDirect = normalizedName ? knownModelIndex.normalized.get(normalizedName) : undefined
  if (namedDirect) return namedDirect

  const inputKeys = [modelId, modelName ?? '']
    .map((value) => modelAliasMatchKey(value))
    .filter(Boolean)
  let best: { model: AIModel; score: number } | undefined
  for (const { model, keys } of knownModelIndex.aliases) {
    for (const inputKey of inputKeys) {
      for (const { key, prefix } of keys) {
        const score = modelAliasMatchScore(inputKey, key, prefix)
        if (score < 0) continue
        if (!best || score > best.score || (score === best.score && !model.deprecated && best.model.deprecated)) {
          best = { model, score }
        }
      }
    }
  }
  return best?.model
}

function modelAliasMatchScore(inputKey: string, candidateKey: string, candidatePrefix: string): number {
  if (inputKey === candidateKey) return 10000 + candidateKey.length
  if (!inputKey.startsWith(candidatePrefix)) return -1
  return modelAliasDecoratorsOnly(inputKey.slice(candidatePrefix.length)) ? candidateKey.length : -1
}

function modelAliasDecoratorsOnly(suffix: string): boolean {
  const tokens = suffix.split('-').filter(Boolean)
  return tokens.length > 0 && tokens.every(isModelAliasDecoratorToken)
}

function isModelAliasDecoratorToken(token: string): boolean {
  return [
    'api',
    'app',
    'beta',
    'chat',
    'console',
    'function',
    'high',
    'image',
    'latest',
    'low',
    'max',
    'medium',
    'minimal',
    'multimodal',
    'preview',
    'reasoning',
    'stable',
    'text',
    'thinking',
    'tool',
    'tools',
    'vision',
    'xhigh',
  ].includes(token) || /^\d{4,8}$/.test(token)
}

function inferModelConfig(modelId: string, providerType: ProviderType): AIModel {
  const defaults = providerDefaults(providerType)
  return {
    id: modelId,
    name: titleCase(normalizeModelId(modelId).replace(/[-_]/g, ' ')),
    provider: providerType,
    contextWindow: defaults.contextWindow,
    maxTokens: defaults.contextWindow,
    maxOutputTokens: defaults.maxOutputTokens,
    defaultMaxTokens: defaults.defaultMaxTokens,
    supportsVision: defaults.supportsVision,
    supportsFiles: defaults.supportsFiles,
    preferredEndpoint: providerType === 'openai' ? 'chat-completions' : undefined,
    source: 'inferred',
    fieldEvidence: Object.fromEntries(MODEL_DEPLOYMENT_FIELDS.map(field => [field, { source: 'inferred' as const }])),
  }
}

function providerDefaults(providerType: ProviderType): Pick<AIModel, 'contextWindow' | 'maxOutputTokens' | 'defaultMaxTokens' | 'supportsVision' | 'supportsFiles'> {
  switch (providerType) {
    case 'openai':
      return { contextWindow: 128000, maxOutputTokens: 16384, defaultMaxTokens: 4096, supportsVision: true, supportsFiles: false }
    case 'anthropic':
      return { contextWindow: 200000, maxOutputTokens: 8192, defaultMaxTokens: 4096, supportsVision: true, supportsFiles: true }
    case 'google':
      return { contextWindow: 1048576, maxOutputTokens: 65536, defaultMaxTokens: 8192, supportsVision: true, supportsFiles: true }
    case 'xiaomi-mimo':
      return { contextWindow: 32768, maxOutputTokens: 4096, defaultMaxTokens: 2048, supportsVision: false, supportsFiles: false }
    case 'openai-compatible':
      return { contextWindow: 32768, maxOutputTokens: 4096, defaultMaxTokens: 2048, supportsVision: false, supportsFiles: false }
  }
}

function titleCase(value: string): string {
  return value.replace(/\b\w/g, (letter) => letter.toUpperCase())
}
