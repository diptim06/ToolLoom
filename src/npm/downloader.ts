import * as crypto from 'crypto';
import * as fs from 'fs';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import { DEFAULT_SAFETY_LIMITS, SafetyLimits } from './types';

export interface TarballIntegrityMetadata {
  integrity?: string;
  shasum?: string;
}

const SRI_ALGORITHM_PRIORITY = ['sha512', 'sha384', 'sha256', 'sha1'] as const;
type SupportedSriAlgorithm = (typeof SRI_ALGORITHM_PRIORITY)[number];

async function hashFile(filePath: string, algorithm: string): Promise<Buffer> {
  const hash = crypto.createHash(algorithm);
  const stream = fs.createReadStream(filePath);
  for await (const chunk of stream) {
    hash.update(chunk as Buffer);
  }
  return hash.digest();
}

function parseBestSriCandidate(
  integrityHeader: string
): { algorithm: SupportedSriAlgorithm; digestBase64: string } | null {
  const candidates = new Map<SupportedSriAlgorithm, string>();
  for (const token of integrityHeader.trim().split(/\s+/)) {
    const match = token.match(/^(sha512|sha384|sha256|sha1)-([A-Za-z0-9+/=]+)$/);
    if (match) {
      const algo = match[1] as SupportedSriAlgorithm;
      if (!candidates.has(algo)) {
        candidates.set(algo, match[2]);
      }
    }
  }
  for (const algo of SRI_ALGORITHM_PRIORITY) {
    const digestBase64 = candidates.get(algo);
    if (digestBase64) {
      return { algorithm: algo, digestBase64 };
    }
  }
  return null;
}

/**
 * Verifies a downloaded tarball against npm registry `dist.integrity` (SRI)
 * or falls back to `dist.shasum` (SHA-1 hex) when `integrity` is absent or unsupported.
 */
export async function verifyTarballIntegrity(
  filePath: string,
  dist: TarballIntegrityMetadata
): Promise<void> {
  const integrity = typeof dist.integrity === 'string' ? dist.integrity.trim() : '';
  const shasum = typeof dist.shasum === 'string' ? dist.shasum.trim().toLowerCase() : '';

  if (integrity) {
    const candidate = parseBestSriCandidate(integrity);
    if (candidate) {
      const actual = await hashFile(filePath, candidate.algorithm);
      const expected = Buffer.from(candidate.digestBase64, 'base64');
      if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
        try {
          await fs.promises.unlink(filePath);
        } catch {
          // ignore cleanup failure
        }
        throw new Error(`Tarball integrity check failed (${candidate.algorithm} mismatch).`);
      }
      return;
    }

    if (!shasum) {
      try {
        await fs.promises.unlink(filePath);
      } catch {
        // ignore cleanup failure
      }
      throw new Error('Unsupported or invalid tarball integrity format.');
    }
  }

  if (shasum) {
    if (!/^[0-9a-f]{40}$/.test(shasum)) {
      try {
        await fs.promises.unlink(filePath);
      } catch {
        // ignore cleanup failure
      }
      throw new Error('Invalid tarball shasum format.');
    }
    const actual = await hashFile(filePath, 'sha1');
    const expected = Buffer.from(shasum, 'hex');
    if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
      try {
        await fs.promises.unlink(filePath);
      } catch {
        // ignore cleanup failure
      }
      throw new Error('Tarball integrity check failed (shasum mismatch).');
    }
    return;
  }

  try {
    await fs.promises.unlink(filePath);
  } catch {
    // ignore cleanup failure
  }
  throw new Error('Tarball integrity verification failed: missing both dist.integrity and dist.shasum.');
}

/**
 * Downloads a package tarball to a destination file path safely.
 */
export async function downloadTarball(
  tarballUrl: string,
  destinationPath: string,
  signal?: AbortSignal,
  limits: SafetyLimits = DEFAULT_SAFETY_LIMITS
): Promise<void> {
  const parsedUrl = new URL(tarballUrl);
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new Error(`Insecure or unsupported tarball protocol: ${parsedUrl.protocol}`);
  }

  const timeoutController = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    timeoutController.abort();
  }, limits.networkTimeoutMs);

  const onAbort = () => timeoutController.abort();
  if (signal) {
    signal.addEventListener('abort', onAbort);
  }

  let fileStream: fs.WriteStream | null = null;
  let sizeLimitError: Error | null = null;

  try {
    const response = await fetch(tarballUrl, {
      method: 'GET',
      signal: timeoutController.signal,
    });

    if (!response.ok) {
      throw new Error(`Failed to download package tarball (HTTP ${response.status} ${response.statusText})`);
    }

    const contentLengthHeader = response.headers.get('content-length');
    if (contentLengthHeader) {
      const contentLength = parseInt(contentLengthHeader, 10);
      if (contentLength > limits.maxDownloadBytes) {
        throw new Error(
          `Package tarball size (${Math.round(contentLength / 1024 / 1024)}MB) exceeds limit of ${Math.round(
            limits.maxDownloadBytes / 1024 / 1024
          )}MB.`
        );
      }
    }

    if (!response.body) {
      throw new Error('Received empty response body for tarball download.');
    }

    fileStream = fs.createWriteStream(destinationPath);
    let downloadedBytes = 0;

    // Convert web stream to Node readable stream
    const nodeReadable = Readable.fromWeb(response.body as import('stream/web').ReadableStream);

    nodeReadable.on('data', (chunk: Buffer) => {
      downloadedBytes += chunk.length;
      if (downloadedBytes > limits.maxDownloadBytes && !sizeLimitError) {
        sizeLimitError = new Error(
          `Package tarball download exceeded limit of ${Math.round(limits.maxDownloadBytes / 1024 / 1024)}MB.`
        );
        timeoutController.abort();
        nodeReadable.destroy(sizeLimitError);
        fileStream?.destroy(sizeLimitError);
      }
    });

    await pipeline(nodeReadable, fileStream);
  } catch (err: unknown) {
    // Clean up partial file on failure
    if (fileStream) {
      try {
        fileStream.close();
      } catch {
        // ignore
      }
    }
    if (fs.existsSync(destinationPath)) {
      try {
        await fs.promises.unlink(destinationPath);
      } catch {
        // ignore
      }
    }

    if (sizeLimitError) {
      throw sizeLimitError;
    }
    if (signal?.aborted) {
      throw new Error('Package download was cancelled.');
    }
    if (timedOut) {
      throw new Error(`Package download timed out after ${limits.networkTimeoutMs / 1000} seconds.`);
    }

    throw err;
  } finally {
    clearTimeout(timer);
    if (signal) {
      signal.removeEventListener('abort', onAbort);
    }
  }
}
