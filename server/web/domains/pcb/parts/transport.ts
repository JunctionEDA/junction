// Only the embedded desktop page installs a transport. Its credentials stay in the editor.
type Transport = (path: string, options: RequestInit) => Promise<Response>;
let transport: Transport | undefined;
export function setPartsTransport(t: Transport): void { transport = t; }
export function partsFetch(path: string, options: RequestInit): Promise<Response> {
  return transport ? transport(path, options) : fetch(path, options);
}
