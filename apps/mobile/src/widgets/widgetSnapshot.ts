import { IdSchema, WidgetSnapshotSchema, type WidgetSnapshot } from '@bookclub/shared';
import { type BookClubNativeApi } from '../../modules/book-club-native';

/** The app-group copy can also name the account that published it (D284). */
export type StoredWidgetSnapshot = WidgetSnapshot & { readonly userId?: string };

const StoredWidgetSnapshotSchema = WidgetSnapshotSchema.extend({ userId: IdSchema.optional() });

export function readWidgetSnapshot(native: Pick<BookClubNativeApi, 'widgetSnapshot'> | null): StoredWidgetSnapshot | null {
  try {
    const json = native?.widgetSnapshot();
    const parsed = json ? StoredWidgetSnapshotSchema.safeParse(JSON.parse(json)) : null;
    return parsed?.success ? parsed.data : null;
  } catch {
    return null;
  }
}
