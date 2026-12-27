import { activity } from './activity/index.js';
import { changes } from './changes/index.js';
import { commands } from './commands/index.js';
import type { FeatureFactory } from './feature.js';
import { files } from './files/index.js';
import { grokFiles } from './grokFiles/index.js';

/** Every feature, in the order their hooks run. */
export const FEATURES: FeatureFactory[] = [activity, commands, files, changes, grokFiles];
