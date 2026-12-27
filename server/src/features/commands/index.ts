import type { FeatureFactory } from '../feature.js';

/** Commands an agent asks the owner to run. Empty until slice 2A, which works only in this folder. */
export const commands: FeatureFactory = () => ({ name: 'commands' });
