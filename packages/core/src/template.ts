/** `{{vars.x}}` / `{{steps.<id>.output}}` substitution. Unknown keys render as ''. */
export function renderTemplate(
  tpl: string,
  scope: {
    vars: Record<string, string>
    steps: Record<string, { output: string }>
  },
): string {
  return tpl.replace(
    /{{\s*(?:vars\.([^\s.{}]+)|steps\.([^\s.{}]+)\.output)\s*}}/g,
    (_match, varName: string | undefined, stepId: string | undefined) => {
      if (varName !== undefined) return scope.vars[varName] ?? ''
      if (stepId !== undefined) return scope.steps[stepId]?.output ?? ''
      return ''
    },
  )
}
