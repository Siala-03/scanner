import { supabase, callEdgeFn } from '../lib/supabase';
import type { IpRestrictionSettings } from '../utils/ipRestriction';
import { setPrinterWidth } from '../utils/receipt';

export type OutletType = 'restaurant' | 'bar' | 'minimart' | 'hotel' | 'cafe';

export interface Restaurant {
  id: string;
  name: string;
  email: string;
  phone: string;
  address: string;
  outlet_type?: OutletType;
  created_at?: string;
  city?: string;
  country?: string;
  logo_url?: string;
  managerCount?: number;
  settings?: Record<string, unknown>;
  is_active?: boolean;
  subscription_status?: 'trial' | 'active' | 'suspended' | 'cancelled';
}

/** Receipt-header settings stored in restaurants.settings.receipt */
export interface RestaurantReceiptSettings {
  logo?: string;    // base64 data URL
  address?: string;
  city?: string;
  country?: string;
  phone?: string;
  email?: string;
  currency?: string; // e.g. 'RWF' | 'KShs' | 'UGX'
  momoCode?: string;
  printerWidth?: '58mm' | '80mm';
  barChitEnabled?: boolean; // when false, hides Bar Chit button on waiter terminal
}

export interface DailyTransactionVisibilitySettings {
  enabled: boolean;
  limit: number;
  visibleOrderIds: string[];
}

export async function fetchDailyTransactionVisibility(
  restaurantId: string,
): Promise<DailyTransactionVisibilitySettings> {
  const { data, error } = await supabase
    .from('restaurants')
    .select('settings')
    .eq('id', restaurantId)
    .single();
  if (error) return { enabled: false, limit: 10, visibleOrderIds: [] };

  const settings = data?.settings as Record<string, unknown> | undefined;
  const raw = settings?.daily_transaction_visibility as Record<string, unknown> | undefined;
  return {
    enabled: raw?.enabled === true,
    limit: 10,
    visibleOrderIds: Array.isArray(raw?.visibleOrderIds)
      ? (raw!.visibleOrderIds as unknown[]).filter((id): id is string => typeof id === 'string')
      : [],
  };
}

export async function saveDailyTransactionVisibility(
  restaurantId: string,
  visibility: DailyTransactionVisibilitySettings,
): Promise<void> {
  const { data: current } = await supabase
    .from('restaurants')
    .select('settings')
    .eq('id', restaurantId)
    .single();
  const existing = ((current as any)?.settings as Record<string, unknown> | undefined) || {};
  const merged = {
    ...existing,
    daily_transaction_visibility: {
      enabled: visibility.enabled,
      limit: 10,
      visibleOrderIds: visibility.visibleOrderIds,
    },
  };
  const { error } = await supabase
    .from('restaurants')
    .update({ settings: merged })
    .eq('id', restaurantId);
  if (error) throw error;
}

export async function fetchRestaurants(): Promise<Restaurant[]> {
  try {
    const rows = await callEdgeFn('restaurants');
    return (rows || []) as Restaurant[];
  } catch (err) {
    console.error('Error fetching restaurants:', err);
    return [];
  }
}

export async function fetchRestaurant(restaurantId: string): Promise<Restaurant> {
  console.log('Fetching restaurant:', restaurantId);
  const { data, error } = await supabase
    .from('restaurants')
    .select('*')
    .eq('id', restaurantId)
    .single();

  if (error) {
    console.error('Error fetching restaurant:', error);
    throw error;
  }
  console.log('Restaurant fetched:', data);
  return data as Restaurant;
}

export async function createRestaurant(restaurant: Partial<Restaurant> & {
  managerName?: string;
  managerEmail?: string;
  managerPhone?: string;
  managerUsername?: string;
  managerPassword?: string;
}): Promise<Restaurant> {
  const result = await callEdgeFn('restaurants', {
    method: 'POST',
    body: {
      name:            restaurant.name        || '',
      email:           restaurant.email       || '',
      phone:           restaurant.phone       || '',
      address:         restaurant.address     || '',
      outlet_type:     restaurant.outlet_type || 'restaurant',
      managerName:     restaurant.managerName,
      managerEmail:    restaurant.managerEmail,
      managerPhone:    restaurant.managerPhone,
      managerUsername: restaurant.managerUsername,
      managerPassword: restaurant.managerPassword,
    },
  });
  return result.restaurant;
}

export async function updateRestaurant(id: string, restaurant: Partial<Restaurant>): Promise<Restaurant> {
  return callEdgeFn('restaurants', {
    method: 'PUT',
    params: { id },
    body: {
      name:        restaurant.name,
      email:       restaurant.email,
      phone:       restaurant.phone,
      address:     restaurant.address,
      outlet_type: restaurant.outlet_type,
    },
  });
}

export async function deleteRestaurant(id: string): Promise<void> {
  await callEdgeFn('restaurants', { method: 'DELETE', params: { id } });
}

export async function setRestaurantActive(id: string, active: boolean): Promise<Restaurant> {
  return callEdgeFn('restaurants', {
    method: 'PUT',
    params: { id },
    body: {
      is_active: active,
      subscription_status: active ? 'active' : 'suspended',
    },
  });
}

/**
 * Load receipt-customisation settings from the restaurant's settings JSONB column.
 * Returns empty object if the restaurant has no settings yet.
 */
export async function fetchReceiptSettings(restaurantId: string): Promise<RestaurantReceiptSettings> {
  const { data, error } = await supabase
    .from('restaurants')
    .select('*')
    .eq('id', restaurantId)
    .single();

  // Some deployed schemas may not include receipt-related columns.
  // We fetch the full row and read optional keys defensively to keep the UI usable.
  if (error) {
    return {
      logo: undefined,
      address: undefined,
      city: undefined,
      country: undefined,
      phone: undefined,
      email: undefined,
      currency: undefined,
    };
  }

  const receiptFromSettings = (data?.settings as Record<string, unknown> | undefined)?.receipt as RestaurantReceiptSettings | undefined;
  const result: RestaurantReceiptSettings = {
    logo: receiptFromSettings?.logo || (data as any)?.logo_url || undefined,
    address: receiptFromSettings?.address || (data as any)?.address || undefined,
    city: receiptFromSettings?.city || (data as any)?.city || undefined,
    country: receiptFromSettings?.country || (data as any)?.country || undefined,
    phone: receiptFromSettings?.phone || (data as any)?.phone || undefined,
    email: receiptFromSettings?.email || (data as any)?.email || undefined,
    currency: receiptFromSettings?.currency || undefined,
    momoCode: receiptFromSettings?.momoCode || (data as any)?.momo_code || undefined,
    printerWidth: receiptFromSettings?.printerWidth || undefined,
  };
  if (result.printerWidth) setPrinterWidth(result.printerWidth);
  return result;
}

/**
 * Persist receipt-customisation settings into restaurants.settings.receipt.
 * Also updates the main name / phone / email / address columns when provided.
 */
export async function saveReceiptSettings(
  restaurantId: string,
  receiptSettings: RestaurantReceiptSettings,
  restaurantName?: string,
): Promise<void> {
  // Update local printer width immediately so callers see the change without re-fetching.
  if (receiptSettings.printerWidth) setPrinterWidth(receiptSettings.printerWidth);

  // Fetch whole row (schema-safe) so we can merge settings when available.
  const { data: current } = await supabase
    .from('restaurants')
    .select('*')
    .eq('id', restaurantId)
    .single();

  const existingSettings = ((current as any)?.settings as Record<string, unknown> | undefined) || {};
  const merged = { ...existingSettings, receipt: receiptSettings };

  // Known-good core columns (these exist in all schemas)
  const corePayload: Record<string, unknown> = {};
  if (restaurantName) corePayload.name = restaurantName;
  if (typeof receiptSettings.address === 'string') corePayload.address = receiptSettings.address;
  if (typeof receiptSettings.phone === 'string') corePayload.phone = receiptSettings.phone;
  if (typeof receiptSettings.email === 'string') corePayload.email = receiptSettings.email;
  if (typeof receiptSettings.city === 'string') corePayload.city = receiptSettings.city;
  if (typeof receiptSettings.country === 'string') corePayload.country = receiptSettings.country;

  let anySaved = false;
  let lastError: any = null;

  // 1. Save core columns first (known to work)
  if (Object.keys(corePayload).length > 0) {
    const logoPayload = typeof receiptSettings.logo === 'string' ? { logo_url: receiptSettings.logo } : {};
    for (const payload of [{ ...corePayload, ...logoPayload }, corePayload]) {
      const { error } = await supabase.from('restaurants').update(payload).eq('id', restaurantId);
      if (!error) { anySaved = true; break; }
      lastError = error;
    }
  }

  // 2. Try momo_code as its own column (may or may not exist)
  if (typeof receiptSettings.momoCode === 'string') {
    const { error } = await supabase.from('restaurants').update({ momo_code: receiptSettings.momoCode }).eq('id', restaurantId);
    if (!error) anySaved = true;
  }

  // 3. Try settings JSONB (may or may not exist — stores momoCode, currency, etc.)
  for (const payload of [{ settings: merged }, { settings: { receipt: receiptSettings } }]) {
    const { error } = await supabase.from('restaurants').update(payload).eq('id', restaurantId);
    if (!error) { anySaved = true; break; }
    lastError = error;
  }

  // 4. Try logo_url separately if not yet saved
  if (typeof receiptSettings.logo === 'string') {
    await supabase.from('restaurants').update({ logo_url: receiptSettings.logo }).eq('id', restaurantId).then(({ error }) => {
      if (!error) anySaved = true;
    });
  }

  if (anySaved) return;

  // 5. Last-resort: each field individually
  const singleFields: Record<string, unknown>[] = [
    ...(restaurantName ? [{ name: restaurantName }] : []),
    ...(typeof receiptSettings.address === 'string' ? [{ address: receiptSettings.address }] : []),
    ...(typeof receiptSettings.phone === 'string' ? [{ phone: receiptSettings.phone }] : []),
    ...(typeof receiptSettings.email === 'string' ? [{ email: receiptSettings.email }] : []),
    ...(typeof receiptSettings.city === 'string' ? [{ city: receiptSettings.city }] : []),
    ...(typeof receiptSettings.country === 'string' ? [{ country: receiptSettings.country }] : []),
  ];

  for (const payload of singleFields) {
    const { error } = await supabase.from('restaurants').update(payload).eq('id', restaurantId);
    if (!error) { anySaved = true; }
    else lastError = error;
  }

  if (anySaved) return;

  const hasReceiptValues = Object.values(receiptSettings).some((value) => {
    if (typeof value === 'string') return value.trim().length > 0;
    return value !== undefined && value !== null;
  });

  if (Object.keys(corePayload).length === 0 && !hasReceiptValues) return;

  throw lastError || new Error('Failed to persist restaurant receipt settings');
}

export async function fetchIpRestriction(restaurantId: string): Promise<IpRestrictionSettings> {
  const { data } = await supabase
    .from('restaurants')
    .select('*')
    .eq('id', restaurantId)
    .maybeSingle();

  const raw = (data?.settings as Record<string, unknown> | undefined)?.ip_restriction as Record<string, unknown> | undefined;
  return {
    enabled: Boolean(raw?.enabled ?? false),
    allowedIps: Array.isArray(raw?.allowed_ips) ? (raw.allowed_ips as string[]) : [],
  };
}

export async function saveIpRestriction(
  restaurantId: string,
  settings: IpRestrictionSettings,
): Promise<void> {
  const { data: current } = await supabase
    .from('restaurants')
    .select('*')
    .eq('id', restaurantId)
    .maybeSingle();

  const existing = ((current as any)?.settings as Record<string, unknown>) || {};
  const merged = {
    ...existing,
    ip_restriction: {
      enabled: settings.enabled,
      allowed_ips: settings.allowedIps,
    },
  };

  const { error } = await supabase
    .from('restaurants')
    .update({ settings: merged })
    .eq('id', restaurantId);

  if (error) throw error;
}

export async function fetchRestaurantPublic(restaurantId: string): Promise<Restaurant> {
  console.log('Fetching restaurant public for ID:', restaurantId);
  const { data, error } = await supabase
    .from('restaurants')
    .select('id, name, email, phone, address, outlet_type, is_active, subscription_status')
    .eq('id', restaurantId)
    .single();

  if (error) {
    console.error('Error fetching restaurant public:', error);
    throw error;
  }
  console.log('Restaurant found:', data);
  return data as Restaurant;
}

