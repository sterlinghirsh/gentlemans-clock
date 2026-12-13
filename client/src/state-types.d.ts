export interface Player {
  guid: string;
  name: string;
  color: string;
  state: 'waiting' | 'playing';
  game_time_used: number;
  turn_time_used: number;
  date_turn_started: number | null;
}

export interface ClockGame {
  state: 'active' | 'paused';
  time_per_turn: number;
  time_per_game: number;
  count_up: boolean;
  public: boolean;
  join_code: string | null;
  players: Player[];
  date_created: string | number | null;
  date_updated: string | number | null;
}

export interface PublicGame extends ClockGame {
  public: true;
  join_code: string;
}

export interface Prefs {
  wakeLock: boolean;
  sound: boolean;
  vibrate: boolean;
  seats: Record<string, string>;
}
