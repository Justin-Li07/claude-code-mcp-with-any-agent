import { defineFeature } from '../feature';
import { ActivityStrip, WorkingOn } from './ActivityStrip';
import { ActivityPart } from './activityStore';
import './activity.css';

export const activity = defineFeature<ActivityPart>({
  name: 'activity',
  open: (ctx) => new ActivityPart(ctx),
  UnderMessage: ActivityStrip,
  AgentNote: WorkingOn,
});
