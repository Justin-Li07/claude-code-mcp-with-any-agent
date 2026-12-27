import { activity } from './activity';
import { changes } from './changes';
import { commands } from './commands';
import type { MakeFakeFeature } from './feature';
import { files } from './files';

export const FAKE_FEATURES: MakeFakeFeature[] = [activity, commands, files, changes];
