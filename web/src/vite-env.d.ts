/// <reference types="vite/client" />
/** SHA-256 of each file under public/setup, by name. */
declare module "virtual:setup-files" {
  const hashes: Record<string, string>;
  export default hashes;
}
