// The drawing board's built script files (vite-board-files.ts): paths under
// the app's base, empty while serving.
declare module 'virtual:board-files' {
  const files: string[];
  export default files;
}
