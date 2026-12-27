import { activity } from './activity';
import { changes } from './changes';
import { commands } from './commands';
import type { Feature } from './feature';
import { files } from './files';

/** In the order they appear when two share a place. */
export const FEATURES: Feature[] = [commands, files, activity, changes];
