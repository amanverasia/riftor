import serverPkg from "../package.json";

/** Bundled as JSON, so it is right in source checkouts and release binaries alike. */
export const RIFTOR_VERSION: string = serverPkg.version;
