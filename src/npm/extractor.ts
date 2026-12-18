import * as fs from 'fs';
import * as path from 'path';
import * as tar from 'tar';
import { DEFAULT_SAFETY_LIMITS, SafetyLimits } from './types';

export interface ExtractionResult {
  packageRoot: string;
  packageJson: Record<string, unknown>;
  fileCount: number;
  totalSize: number;
}

/**
 * Safely extracts a package tarball into a destination directory with Tar Slip protection,
 * cancellation support, and size/file count limits.
 */
export async function extractTarball(
  tarballPath: string,
  destinationDir: string,
  signal?: AbortSignal,
  limits: SafetyLimits = DEFAULT_SAFETY_LIMITS
): Promise<ExtractionResult> {
  if (signal?.aborted) {
    throw new Error('Package extraction was cancelled.');
  }

  await fs.promises.mkdir(destinationDir, { recursive: true });

  const canonicalDestDir = path.resolve(destinationDir);

  let fileCount = 0;
  let totalSize = 0;

  try {
    await tar.x({
      file: tarballPath,
      cwd: canonicalDestDir,
      filter: (entryPath: string, entry: tar.ReadEntry) => {
        // Check cancellation
        if (signal?.aborted) {
          throw new Error('Package extraction was cancelled.');
        }

        // Limit file count
        fileCount++;
        if (fileCount > limits.maxFileCount) {
          throw new Error(
            `Archive file count limit exceeded (maximum ${limits.maxFileCount} files).`
          );
        }

        // Limit total uncompressed size
        totalSize += entry.size || 0;
        if (totalSize > limits.maxUncompressedBytes) {
          throw new Error(
            `Archive uncompressed size limit exceeded (maximum ${Math.round(
              limits.maxUncompressedBytes / 1024 / 1024
            )}MB).`
          );
        }

        // Check path traversal (Zip Slip / Tar Slip)
        if (path.isAbsolute(entryPath)) {
          throw new Error(`Malicious tar entry detected: absolute path "${entryPath}".`);
        }

        const resolvedEntryPath = path.resolve(canonicalDestDir, entryPath);
        const relativeToDest = path.relative(canonicalDestDir, resolvedEntryPath);

        if (relativeToDest.startsWith('..') || path.isAbsolute(relativeToDest)) {
          throw new Error(
            `Malicious tar entry detected: path traversal attempt for "${entryPath}".`
          );
        }

        // Check link traversal for symlinks or hardlinks
        const entryType = (entry as { type?: string }).type;
        const linkpath = (entry as { linkpath?: string }).linkpath;
        if (linkpath && (entryType === 'SymbolicLink' || entryType === 'Link')) {
          if (path.isAbsolute(linkpath)) {
            throw new Error(
              `Malicious tar link entry detected: absolute link path "${linkpath}".`
            );
          }

          // Hardlinks (Link) resolve relative to the extraction root (cwd),
          // while symbolic links (SymbolicLink) resolve relative to the entry's containing directory.
          const targetBase =
            entryType === 'Link'
              ? canonicalDestDir
              : path.dirname(resolvedEntryPath);

          const resolvedLink = path.resolve(targetBase, linkpath);
          const linkRel = path.relative(canonicalDestDir, resolvedLink);
          if (linkRel.startsWith('..') || path.isAbsolute(linkRel)) {
            throw new Error(
              `Malicious tar link entry detected: link traversal attempt for "${linkpath}".`
            );
          }
        }

        return true;
      },
    });

    if (signal?.aborted) {
      throw new Error('Package extraction was cancelled.');
    }

    // Locate package.json inside extracted directory
    const packageInSubdir = path.join(canonicalDestDir, 'package', 'package.json');
    const packageAtRoot = path.join(canonicalDestDir, 'package.json');

    let packageRoot: string;
    let packageJsonPath: string;

    if (fs.existsSync(packageInSubdir)) {
      packageRoot = path.join(canonicalDestDir, 'package');
      packageJsonPath = packageInSubdir;
    } else if (fs.existsSync(packageAtRoot)) {
      packageRoot = canonicalDestDir;
      packageJsonPath = packageAtRoot;
    } else {
      throw new Error('Invalid package archive: package.json not found in extracted contents.');
    }

    // Read and parse package.json
    const rawContent = await fs.promises.readFile(packageJsonPath, 'utf8');
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(rawContent);
    } catch {
      throw new Error('Extracted package.json is not valid JSON.');
    }

    if (!parsed || typeof parsed !== 'object') {
      throw new Error('Extracted package.json did not contain a valid JSON object.');
    }

    return {
      packageRoot,
      packageJson: parsed,
      fileCount,
      totalSize,
    };
  } catch (err) {
    try {
      if (fs.existsSync(canonicalDestDir)) {
        await fs.promises.rm(canonicalDestDir, { recursive: true, force: true });
      }
    } catch {
      // ignore
    }
    throw err;
  }
}
