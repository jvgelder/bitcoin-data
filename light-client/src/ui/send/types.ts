import type { SendStep } from '../sendFormModel';

export interface SendMessage {
  tone: 'success' | 'error' | 'info';
  text: string;
}

export interface SendFeedback {
  setStep: (step: SendStep) => void;
  setMessage: (message: SendMessage | undefined) => void;
}
