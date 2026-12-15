import { z } from 'zod'
import { ROOT_CAUSE_CATEGORIES } from '../scenarios/types'
import { SERVICE_NAMES } from '../scenarios/services'

/** The structured result every model must produce via the submit_diagnosis tool. */
export const DiagnosisSchema = z.object({
  summary: z.string().min(10).max(1200),
  root_cause_category: z.enum(ROOT_CAUSE_CATEGORIES),
  root_cause_service: z.enum(SERVICE_NAMES as [string, ...string[]]),
  confidence: z.number().min(0).max(1),
  evidence: z
    .array(z.object({ id: z.string().max(80), why: z.string().max(300) }))
    .min(1)
    .max(10),
  remediation: z.array(z.string().max(300)).max(6),
})
export type Diagnosis = z.infer<typeof DiagnosisSchema>

export const SUBMIT_TOOL_NAME = 'submit_diagnosis'

/** Hand-written JSON schema (portable across Claude, Nova and Mistral tool use). */
export const submitDiagnosisSpec = {
  name: SUBMIT_TOOL_NAME,
  description:
    'Submit the final root-cause diagnosis. Call exactly once, when you are done investigating. Evidence ids must be ids you saw in tool output: log ids (L-0123), change ids (dep-..., cfg-..., flag-...), metrics (M:service/metric) or document sections (RB-01#2).',
  inputSchema: {
    json: {
      type: 'object',
      properties: {
        summary: { type: 'string', description: 'What happened and why, 2-5 sentences.' },
        root_cause_category: { type: 'string', enum: [...ROOT_CAUSE_CATEGORIES] },
        root_cause_service: { type: 'string', enum: SERVICE_NAMES, description: 'The service where the root cause lives (not necessarily where the alert fired).' },
        confidence: { type: 'number', description: '0 to 1' },
        evidence: {
          type: 'array',
          items: { type: 'object', properties: { id: { type: 'string' }, why: { type: 'string' } }, required: ['id', 'why'] },
        },
        remediation: { type: 'array', items: { type: 'string' }, description: 'Recommended actions for a human operator.' },
      },
      required: ['summary', 'root_cause_category', 'root_cause_service', 'confidence', 'evidence', 'remediation'],
    },
  },
} as const
