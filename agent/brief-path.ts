// Whether the brief names the repository-relative `path`.
export function briefNamesPath(brief: string | undefined, path: string): boolean {
  return (brief ?? '').includes(path);
}
