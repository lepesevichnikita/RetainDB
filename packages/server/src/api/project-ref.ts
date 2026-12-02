/**
 * What may name a project. Kept free of the database so the rule is testable on its own.
 */

/**
 * A project is named, not addressed. A filesystem path here is a bug with real
 * consequences: the hook sent its cwd, the server turned that path into a project, and
 * every session that ran from the same directory joined one graph regardless of which
 * repository it was actually working on.
 */
export function isProjectName(ref: string): boolean {
  const value = (ref || "").trim();
  if (!value || value.startsWith("~") || value.startsWith("/") || value.startsWith("\\")) return false;
  if (/^[a-zA-Z]:[\\/]/.test(value)) return false;
  return !value.includes("\\");
}
