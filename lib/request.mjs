import { createHash } from 'node:crypto'
import { SplitError } from './errors.mjs'

const MAX = 16 * 1024 * 1024
const modelPattern = /^codex\/[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/
const fields = new Set(`model input messages instructions stream stream_options store tools tool_choice
  parallel_tool_calls reasoning reasoning_effort reasoning_summary text response_format verbosity
  max_tokens max_completion_tokens max_output_tokens max_tool_calls temperature top_p top_logprobs
  stop seed n logprobs logit_bias frequency_penalty presence_penalty user metadata service_tier
  include prompt_cache_key prompt_cache_retention truncation context_management safety_identifier
  modalities prediction function_call functions background previous_response_id conversation
  client_metadata`.split(/\s+/))
const bad = (detail) => new SplitError('invalid_request', detail, 400)

export function modelsOf(account) {
  if (!Array.isArray(account.models)) return []
  // Magpie ce9dc79 returns the bare model ID despite the field comment.
  const ids = account.models.filter((id) => typeof id === 'string')
    .map((id) => id.includes('/') ? id : 'codex/' + id)
    .filter((id) => modelPattern.test(id))
  return [...new Set(ids)]
}

export function requireModel(account, id) {
  if (!modelsOf(account).includes(id)) throw bad('Model not listed for this Codex account.')
}

function validTool(tool) {
  if (tool?.type === 'namespace') return Array.isArray(tool.tools) && tool.tools.every(validTool)
  return ['function', 'custom', 'tool_search'].includes(tool?.type)
}

export async function readBody(req, slot) {
  if (
    !/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '') ||
    (req.headers['content-encoding'] || 'identity') !== 'identity'
  ) {
    throw new SplitError('unsupported_media_type', 'Send uncompressed application/json.', 415)
  }
  const tooLarge = () => new SplitError('body_too_large', '16 MiB request limit.', 413)
  if (Number(req.headers['content-length']) > MAX) throw tooLarge()
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX) throw tooLarge()
    chunks.push(chunk)
  }
  let body
  try {
    body = JSON.parse(Buffer.concat(chunks).toString())
  } catch {
    throw bad('Invalid JSON.')
  }
  return prepareBody(body, slot)
}

export function prepareBody(body, slot) {
  if (typeof body?.model !== 'string' || Object.keys(body).some((k) => !fields.has(k))) {
    throw bad('Missing model or unsupported request field.')
  }
  if (!body.model.includes('/')) body.model = 'codex/' + body.model
  if (!modelPattern.test(body.model)) throw bad('Use a Codex model from /v1/models.')
  if (
    body.background || body.previous_response_id || body.conversation ||
    (body.stream !== undefined && typeof body.stream !== 'boolean') ||
    (body.n !== undefined && body.n !== 1) ||
    (body.tools && (!Array.isArray(body.tools) || !body.tools.every(validTool)))
  ) {
    throw bad('Use one stateless text request with client-side tools.')
  }
  delete body.client_metadata
  delete body.previous_response_id
  delete body.conversation
  delete body.background
  body.store = false
  if ('prompt_cache_key' in body) {
    if (typeof body.prompt_cache_key !== 'string') throw bad('Invalid prompt_cache_key.')
    body.prompt_cache_key = createHash('sha256').update(slot + ':' + body.prompt_cache_key).digest('hex')
  }
  return body
}
