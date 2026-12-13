import type {GateProject} from './kitten/devtools/gate/project.ts';

export default {
  compatExceptions: {
    'api.Navigator.vibrate': {target: 'chrome', reason: 'A vibration cue needs a compatible device. The app hides the vibration control and supports audible turn cues.'},
  },
} satisfies GateProject;
