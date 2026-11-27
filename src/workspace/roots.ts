import { lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { expandHomePath } from "../config.js";

export class AccessDeniedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AccessDeniedError";
  }
}

export function isPathInsideRoot(targetPath: string, rootPath: string): boolean {
  const resolvedTarget = resolve(expandHomePath(targetPath));
  const resolvedRoot = resolve(expandHomePath(rootPath));
  const rel = relative(resolvedRoot, resolvedTarget);

  return (
    rel === "" ||
    (!isAbsolute(rel) &&
      rel !== ".." &&
      !rel.startsWith(`..${sep}`) &&
      !rel.startsWith("../") &&
      !rel.startsWith("..\\"))
  );
}

export function assertAllowedPath(targetPath: string, allowedRoots: readonly string[]): string {
  const resolvedTarget = resolve(expandHomePath(targetPath));
  if (allowedRoots.some((root) => isPathInsideRoot(resolvedTarget, root))) {
    return resolvedTarget;
  }
  throw new AccessDeniedError(`Path is outside allowed roots: ${targetPath}`);
}

export function resolveAllowedPath(
  inputPath: string,
  cwd: string,
  allowedRoots: readonly string[],
): string {
  if (inputPath.includes("\u0000")) {
    throw new AccessDeniedError("Path contains null bytes.");
  }
  const absolutePath = resolve(cwd, expandHomePath(inputPath));
  return assertAllowedPath(absolutePath, allowedRoots);
}

export async function canonicalizePath(targetPath: string): Promise<string> {
  const absolutePath = resolve(expandHomePath(targetPath));
  let candidate = absolutePath;

  for (;;) {
    try {
      const boundary = await realpath(candidate);
      const suffix = relative(candidate, absolutePath);
      return suffix ? resolve(boundary, suffix) : boundary;
    } catch (error) {
      if (!isMissingPathError(error)) throw error;

      // Block dangling symlinks so non-existent targets cannot pivot outside roots.
      try {
        const stats = await lstat(candidate);
        if (stats.isSymbolicLink()) {
          throw new AccessDeniedError(`Cannot resolve symbolic link: ${targetPath}`);
        }
      } catch (lstatError) {
        if (!isMissingPathError(lstatError)) throw lstatError;
      }

      const parent = dirname(candidate);
      if (parent === candidate) throw error;
      candidate = parent;
    }
  }
}

export async function resolveCanonicalAllowedPath(
  inputPath: string,
  cwd: string,
  allowedRoots: readonly string[],
): Promise<string> {
  const absolutePath = resolveAllowedPath(inputPath, cwd, allowedRoots);
  const canonicalPath = await canonicalizePath(absolutePath);

  for (const root of allowedRoots) {
    let canonicalRoot: string;
    try {
      canonicalRoot = await realpath(resolve(expandHomePath(root)));
    } catch (error) {
      if (isMissingPathError(error)) continue;
      throw error;
    }

    if (isPathInsideRoot(canonicalPath, canonicalRoot)) {
      return canonicalPath;
    }
  }

  throw new AccessDeniedError(`Path is outside allowed roots: ${inputPath}`);
}

export async function resolvePathInsideCanonicalRoot(
  inputPath: string,
  cwd: string,
  logicalRoot: string,
  canonicalRoot: string,
): Promise<string> {
  const absolutePath = resolveAllowedPath(inputPath, cwd, [logicalRoot]);
  const canonicalPath = await canonicalizePath(absolutePath);

  if (isPathInsideRoot(canonicalPath, canonicalRoot)) {
    return canonicalPath;
  }
  throw new AccessDeniedError(`Path is outside workspace root: ${inputPath}`);
}

export function isMissingPathError(error: unknown): boolean {
  if (!error || typeof error !== "object" || !("code" in error)) return false;
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}
