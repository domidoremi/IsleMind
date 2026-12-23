import { isSkillVariableName, SKILL_VARIABLE_LIMIT } from '@/core'
import type { SkillDefinition, SkillVariable } from '@/types/skillContracts'

/** Imported variable metadata is JSON. Check it before extracting names or building controls. */
export function skillVariableFields(skills: SkillDefinition[], extract: (skill: SkillDefinition) => string[]): SkillVariable[] | undefined {
  const declared = new Map<string, SkillVariable>()
  for (const skill of skills) for (const field of skill.variables ?? []) {
    if (!field || !isSkillVariableName(field.name) || declared.has(field.name) ||
      !['text', 'number', 'boolean', 'choice'].includes(field.type) ||
      (field.label !== undefined && typeof field.label !== 'string') ||
      (field.required !== undefined && typeof field.required !== 'boolean') ||
      (field.defaultValue !== undefined && !['string', 'number', 'boolean'].includes(typeof field.defaultValue))) return undefined
    if (field.type === 'choice' && (!Array.isArray(field.options) || !field.options.length ||
      field.options.some(option => typeof option !== 'string' || !option.trim()) ||
      new Set(field.options).size !== field.options.length)) return undefined
    declared.set(field.name, field)
  }
  // Plain template placeholders remain optional in chat; SKILL.md owns its literal placeholders.
  const names = [...new Set(skills.flatMap(extract))]
  if (names.length > SKILL_VARIABLE_LIMIT || !names.every(isSkillVariableName)) return undefined
  return names.sort().map(name => declared.get(name) ?? { name, type: 'text' })
}

/** Blank is distinct from false and zero. Undefined means the draft cannot be applied. */
export function parseSkillVariableDraft(field: Pick<SkillVariable, 'type' | 'options' | 'required'>, text: string) {
  if (!text.trim()) return field.required ? undefined : field.type === 'text' ? text : ''
  switch (field.type) {
    case 'number': {
      const value = Number(text)
      return Number.isFinite(value) ? value : undefined
    }
    case 'boolean': return text === 'true' ? true : text === 'false' ? false : undefined
    case 'choice': return Array.isArray(field.options) && field.options.includes(text) ? text : undefined
    case 'text': return text
  }
}
