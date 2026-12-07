// The askBar's model is told which model it is.
//
// A model cannot know which deployment serves it, and the WIP query prompt
// opens with a role ("You are a WIP query assistant"), not a model. Models
// trained on other models' output then answer "which model are you?" with
// whatever their context suggests: an open model behind an OpenAI-compatible
// endpoint has called itself Claude, and denied being itself. The KB knows the
// configured model, so the system prompt says it. The line changes only when
// the configuration does, so prompt caching is unaffected.

import type { LlmSettings } from './llm-config.ts'

export function modelIdentityLine(settings: Pick<LlmSettings, 'provider' | 'model'>): string {
  const served = settings.provider === 'anthropic'
    ? `Anthropic's ${settings.model}`
    : `${settings.model}, served through an OpenAI-compatible endpoint`
  return `## Model\nYou are the WIP query assistant, running on ${served}. `
    + `If asked which model you are, say that; do not claim to be any other model.`
}
