import { readPackageVersion } from 'pi-helper-core';

/** Version reported in every envelope; read from `package.json` so a release cannot drift. */
export const TOOL_VERSION = readPackageVersion(new URL('../../package.json', import.meta.url));
