// vite-bench-sha.ts: a file's SHA-256 in a bench build, undefined elsewhere.
declare module '*?sha256' {
  const sha: string | undefined;
  export default sha;
}
