export function parseShellOutput(raw: string, allowBareMetadata = false): {
  text: string;
  exitCode?: number;
  durationSec?: number;
  sessionId?: string;
} {
  // Match only a leading shell header, so similar lines printed by the command stay intact.
  const header = raw.match(/^(?:(?:Chunk ID:|Wall time:|Process exited with code|Exit code:|Process running with session ID|Original token count:)[^\r\n]*\r?\n)+(?:Final output|Output):(?:\r?\n|$)/i)?.[0];
  const metadata = header ?? (allowBareMetadata ? raw : '');
  const code = Number(metadata.match(/^(?:Process exited with code|Exit code:)[ \t]*(-?\d+)[ \t]*\r?$/im)?.[1]);
  const duration = Number(metadata.match(/^Wall time:[ \t]*(\d+(?:\.\d+)?)[ \t]+seconds?[ \t]*\r?$/im)?.[1]);
  const sessionId = metadata.match(/^Process running with session ID[ \t]*(\S+)/im)?.[1];
  return {
    text: header ? raw.slice(header.length) : raw,
    ...(Number.isSafeInteger(code) ? { exitCode: code } : {}),
    ...(Number.isFinite(duration) ? { durationSec: duration } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
  };
}
