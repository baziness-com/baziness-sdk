import { BazinessError } from './errors.js';
import type { Transport } from './http.js';

export type GameBannerKind = 'game_offer' | 'campaign';

export type GameBannerContext = Record<string, string | number | boolean>;

export interface GameBannerLink {
  id: number;
  type: string;
  url: string;
  trackerUrl: string | null;
  sourceBasedUrls: unknown;
  coinReward: number | null;
}

export interface GameBannerTarget {
  clientId: number;
  slug: string | null;
  webUrl: string | null;
  links: GameBannerLink[];
}

export interface GameBanner {
  id: number;
  kind: GameBannerKind;
  imageUrl: string;
  title: string;
  buttonText: string;
  campaignUrl: string | null;
  target: GameBannerTarget | null;
}

const isId = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const text = (value: unknown): string | null => (typeof value === 'string' ? value : null);

export class GameBanners {
  constructor(private readonly transport: Transport) {}

  async get(userId: number, context?: GameBannerContext): Promise<GameBanner | null> {
    if (!isId(userId)) throw new TypeError('Baziness userId must be a positive safe integer');
    const value = await this.transport.request<Record<string, unknown> | null>({
      operation: 'getGameBanner', method: 'POST', path: '/content/get-game-banner',
      body: { userId, context }, auth: 'client', idempotent: true,
    });
    if (value == null) return null;
    const banner = toBanner(value);
    if (!banner) throw new BazinessError('getGameBanner: the platform sent an invalid game banner', 'getGameBanner', 200);
    return banner;
  }

  async seen(gameBannerId: number, userId: number): Promise<void> {
    await this.track(gameBannerId, userId, 'seen');
  }

  async click(gameBannerId: number, userId: number): Promise<void> {
    await this.track(gameBannerId, userId, 'click');
  }

  private async track(gameBannerId: number, userId: number, eventType: 'seen' | 'click'): Promise<void> {
    if (!isId(gameBannerId) || !isId(userId)) {
      throw new TypeError('gameBannerId and Baziness userId must be positive safe integers');
    }
    await this.transport.request<void>({
      operation: 'trackGameBannerEvent', method: 'POST', path: '/content/game-banner-event',
      body: { gameBannerId, userId, eventType }, auth: 'client', idempotent: false, expectJson: false,
    });
  }
}

function toBanner(value: Record<string, unknown>): GameBanner | null {
  const imageUrl = text(value.imageUrl);
  const title = text(value.title);
  const buttonText = text(value.buttonText);
  const campaignUrl = text(value.campaignUrl);
  const target = toTarget(value.target);
  if (!isId(value.id) || imageUrl == null || title == null || buttonText == null) return null;
  if (value.kind === 'campaign' && !campaignUrl?.trim()) return null;
  if (value.kind === 'game_offer' && !target) return null;
  if (value.kind !== 'campaign' && value.kind !== 'game_offer') return null;
  return { id: value.id, kind: value.kind, imageUrl, title, buttonText, campaignUrl, target };
}

function toTarget(value: unknown): GameBannerTarget | null {
  if (value == null || typeof value !== 'object') return null;
  const target = value as Record<string, unknown>;
  if (!isId(target.clientId)) return null;
  const links = Array.isArray(target.links) ? target.links.flatMap((link) => toLink(link)) : [];
  return { clientId: target.clientId, slug: text(target.slug), webUrl: text(target.webUrl), links };
}

function toLink(value: unknown): GameBannerLink[] {
  if (value == null || typeof value !== 'object') return [];
  const link = value as Record<string, unknown>;
  const type = text(link.type);
  const url = text(link.url);
  if (typeof link.id !== 'number' || type == null || url == null) return [];
  return [{
    id: link.id,
    type,
    url,
    trackerUrl: text(link.trackerUrl),
    sourceBasedUrls: link.sourceBasedUrls ?? null,
    coinReward: typeof link.coinReward === 'number' ? link.coinReward : null,
  }];
}
