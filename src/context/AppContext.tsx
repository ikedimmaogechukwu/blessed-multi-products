import React, { createContext, useContext, useState, useEffect } from 'react';
import {
  onAuthStateChanged,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  signOut,
  sendPasswordResetEmail,
  GoogleAuthProvider,
  signInWithPopup,
  signInWithRedirect,
  getRedirectResult,
  User as FirebaseUser
} from 'firebase/auth';
import {
  collection,
  doc,
  getDoc,
  getDocs,
  setDoc,
  deleteDoc,
  updateDoc,
  onSnapshot,
  query,
  where,
  orderBy
} from 'firebase/firestore';

import { auth, db, handleFirestoreError, OperationType } from '../firebase';
import {
  Product,
  CartItem,
  Order,
  UserProfile,
  StoreSettings,
  Coupon,
  ContactMessage,
  Testimonial
} from '../types';
import {
  INITIAL_PRODUCTS,
  INITIAL_SETTINGS,
  INITIAL_COUPONS,
  INITIAL_TESTIMONIALS
} from '../data/seedData';

export interface AppContextType {
  user: FirebaseUser | null;
  userProfile: UserProfile | null;
  authLoading: boolean;
  products: Product[];
  orders: Order[];
  testimonials: Testimonial[];
  coupons: Coupon[];
  settings: StoreSettings;
  cart: CartItem[];
  wishlist: string[]; // Product IDs
  contacts: ContactMessage[]; // Admin view
  dbMode: 'cloudflare' | 'local' | 'firebase';
  setDbMode: (mode: 'cloudflare' | 'local' | 'firebase') => void;
  effectiveCloudEngine: 'cloudflare-d1' | 'firestore' | 'local';
  hasPendingLocalEdits: boolean;
  cloudflareStatus: {
    runtime: string;
    d1Connected: boolean;
    checking: boolean;
    lastChecked?: string;
    error?: string;
  };
  checkCloudflareBackend: () => Promise<void>;
  syncLocalToCloud: (options?: { silent?: boolean }) => Promise<void>;
  
  // Auth Functions
  loginWithEmail: (email: string, pass: string) => Promise<void>;
  registerWithEmail: (email: string, pass: string, name: string, phone?: string) => Promise<void>;
  resetPassword: (email: string) => Promise<void>;
  loginWithGoogle: () => Promise<void>;
  logout: () => Promise<void>;
  updateProfileAddress: (address: string) => Promise<void>;
  saveAddress: (address: string) => Promise<void>;
  updateProfileDetails: (fullName: string, phone: string) => Promise<void>;
  
  // Shopping Functions
  addToCart: (product: Product, quantity?: number) => void;
  removeFromCart: (productId: string) => void;
  updateCartQuantity: (productId: string, quantity: number) => void;
  clearCart: () => void;
  toggleWishlist: (productId: string) => void;
  applyCoupon: (code: string) => Coupon | null;
  submitOrder: (orderData: Omit<Order, 'id' | 'createdAt' | 'updatedAt'>) => Promise<string>;
  submitReview: (productId: string, rating: number, content: string) => Promise<void>;

  // Admin Actions
  addProduct: (product: Omit<Product, 'id' | 'reviews' | 'rating'>) => Promise<void>;
  editProduct: (product: Product) => Promise<void>;
  deleteProduct: (productId: string) => Promise<void>;
  updateOrderStatus: (orderId: string, status: string, deliveryDetails?: string) => Promise<void>;
  updateOrderPaymentStatus: (orderId: string, status: 'paid' | 'pending_confirmation' | 'unpaid') => Promise<void>;
  updateSettings: (newSettings: StoreSettings) => Promise<void>;
  seedDatabase: () => Promise<void>;
  addTestimonial: (t: Omit<Testimonial, 'id' | 'createdAt'>) => Promise<void>;
  deleteTestimonial: (id: string) => Promise<void>;
  addCoupon: (c: Coupon) => Promise<void>;
  deleteCoupon: (code: string) => Promise<void>;
  submitContactMessage: (msg: Omit<ContactMessage, 'id' | 'createdAt' | 'status'>) => Promise<void>;
  updateContactStatus: (id: string, status: 'Unread' | 'Read' | 'Resolved') => Promise<void>;
}

const AppContext = createContext<AppContextType | undefined>(undefined);

function stripUndefined<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => stripUndefined(item)) as unknown as T;
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) {
        out[k] = stripUndefined(v);
      }
    }
    return out as T;
  }
  return value;
}

function sanitizeDocId(raw: string, fallback = 'item'): string {
  const cleaned = String(raw || '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 120);
  return cleaned || fallback;
}

function detectPendingLocalEdits(): boolean {
  try {
    if (localStorage.getItem('blessed_cloud_synced_at')) {
      return false;
    }
    const p = localStorage.getItem('blessed_local_products');
    const s = localStorage.getItem('blessed_local_settings');
    const c = localStorage.getItem('blessed_local_coupons');
    const t = localStorage.getItem('blessed_local_testimonials');
    if (p && p !== JSON.stringify(INITIAL_PRODUCTS)) return true;
    if (s && s !== JSON.stringify(INITIAL_SETTINGS)) return true;
    if (c && c !== JSON.stringify(INITIAL_COUPONS)) return true;
    if (t && t !== JSON.stringify(INITIAL_TESTIMONIALS)) return true;
  } catch {
    return false;
  }
  return false;
}

export const AppProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  // DB Mode preference (defaults to Cloudflare backend)
  const [dbMode, setDbModeState] = useState<'cloudflare' | 'local' | 'firebase'>(() => {
    const saved = localStorage.getItem('blessed_db_mode');
    if (saved === 'firebase' || saved === 'local' || saved === 'cloudflare') {
      return saved;
    }
    return 'cloudflare';
  });

  const setDbMode = (mode: 'cloudflare' | 'local' | 'firebase') => {
    localStorage.setItem('blessed_db_mode', mode);
    setDbModeState(mode);
  };

  const [cloudflareStatus, setCloudflareStatus] = useState<{
    runtime: string;
    d1Connected: boolean;
    checking: boolean;
    lastChecked?: string;
    error?: string;
  }>({
    runtime: 'checking',
    d1Connected: false,
    checking: false,
  });

  // Only treat Cloudflare D1 as cross-device active when running on Cloudflare Workers with DB bound.
  // Otherwise, automatically use Cloud Firestore so desktop & phone always stay in sync.
  const useCloudflareD1 =
    dbMode === 'cloudflare' &&
    cloudflareStatus.runtime === 'cloudflare-workers' &&
    cloudflareStatus.d1Connected;
  const useCloudFirestore = dbMode === 'firebase' || (dbMode === 'cloudflare' && !useCloudflareD1);
  const effectiveCloudEngine: 'cloudflare-d1' | 'firestore' | 'local' =
    dbMode === 'local' ? 'local' : useCloudflareD1 ? 'cloudflare-d1' : 'firestore';

  const [user, setUser] = useState<FirebaseUser | null>(null);
  const [userProfile, setUserProfile] = useState<UserProfile | null>(null);
  const [authLoading, setAuthLoading] = useState(true);
  const [hasPendingLocalEdits, setHasPendingLocalEdits] = useState<boolean>(() => detectPendingLocalEdits());
  const autoSyncAttemptedRef = React.useRef(false);

  // --- LOCAL SANBOX DATA INITS ---
  const [products, setProducts] = useState<Product[]>(() => {
    const saved = localStorage.getItem('blessed_local_products');
    if (saved) {
      try { return JSON.parse(saved); } catch (e) { console.error(e); }
    }
    return INITIAL_PRODUCTS;
  });

  const [orders, setOrders] = useState<Order[]>(() => {
    const saved = localStorage.getItem('blessed_local_orders');
    return saved ? JSON.parse(saved) : [];
  });

  const [settings, setSettings] = useState<StoreSettings>(() => {
    const saved = localStorage.getItem('blessed_local_settings');
    return saved ? JSON.parse(saved) : INITIAL_SETTINGS;
  });

  const [coupons, setCoupons] = useState<Coupon[]>(() => {
    const saved = localStorage.getItem('blessed_local_coupons');
    return saved ? JSON.parse(saved) : INITIAL_COUPONS;
  });

  const [testimonials, setTestimonials] = useState<Testimonial[]>(() => {
    const saved = localStorage.getItem('blessed_local_testimonials');
    return saved ? JSON.parse(saved) : INITIAL_TESTIMONIALS;
  });

  const [contacts, setContacts] = useState<ContactMessage[]>(() => {
    const saved = localStorage.getItem('blessed_local_contacts');
    return saved ? JSON.parse(saved) : [];
  });

  // Local Storage Cart & Wishlist persistence
  const [cart, setCart] = useState<CartItem[]>(() => {
    const saved = localStorage.getItem('blessed_cart');
    return saved ? JSON.parse(saved) : [];
  });
  const [wishlist, setWishlist] = useState<string[]>(() => {
    const saved = localStorage.getItem('blessed_wishlist');
    return saved ? JSON.parse(saved) : [];
  });

  // Keep LocalStorage synched
  useEffect(() => {
    localStorage.setItem('blessed_cart', JSON.stringify(cart));
  }, [cart]);

  useEffect(() => {
    localStorage.setItem('blessed_wishlist', JSON.stringify(wishlist));
  }, [wishlist]);

  // Auth Listener
  useEffect(() => {
    if (!useCloudFirestore) {
      const savedUser = localStorage.getItem('blessed_local_user');
      const savedProfile = localStorage.getItem('blessed_local_profile');
      if (savedUser && savedProfile) {
        setUser(JSON.parse(savedUser));
        setUserProfile(JSON.parse(savedProfile));
      } else {
        // Pre-authenticate mock local administrator to satisfy immediate product modifications!
        const mockAdminUser = {
          uid: 'mock-admin-uid-123',
          email: 'ogechukwublessing009@gmail.com',
          displayName: 'Blessed Admin (Local)',
          emailVerified: true
        } as any;
        const mockAdminProfile: UserProfile = {
          id: 'mock-admin-uid-123',
          fullName: 'Blessed Admin (Local)',
          email: 'ogechukwublessing009@gmail.com',
          phone: '+234 801 234 5678',
          savedAddresses: ['1 Main Street, Lagos, Nigeria'],
          isAdmin: true,
          createdAt: new Date().toISOString()
        };
        setUser(mockAdminUser);
        setUserProfile(mockAdminProfile);
        localStorage.setItem('blessed_local_user', JSON.stringify(mockAdminUser));
        localStorage.setItem('blessed_local_profile', JSON.stringify(mockAdminProfile));
      }
      setAuthLoading(false);
      return;
    }

    getRedirectResult(auth).catch((err) => {
      console.warn('Google redirect sign-in notice:', err?.message);
    });

    const unsubscribe = onAuthStateChanged(auth, async (currentUser) => {
      setUser(currentUser);
      if (currentUser) {
        const isDefaultAdmin = currentUser.email?.toLowerCase() === 'ogechukwublessing009@gmail.com';
        const userDocRef = doc(db, 'users', currentUser.uid);
        try {
          const userDocSnap = await getDoc(userDocRef);
          if (userDocSnap.exists()) {
            const data = userDocSnap.data();
            setUserProfile({
              id: currentUser.uid,
              fullName: data.fullName || currentUser.displayName || 'No Name',
              email: data.email || currentUser.email || '',
              phone: data.phone || '',
              savedAddresses: data.savedAddresses || [],
              isAdmin: data.isAdmin || isDefaultAdmin,
              createdAt: data.createdAt
            });
          } else {
            const newProfile: UserProfile = {
              id: currentUser.uid,
              fullName: currentUser.displayName || 'Blessed Customer',
              email: currentUser.email || '',
              phone: '',
              savedAddresses: [],
              isAdmin: isDefaultAdmin,
              createdAt: new Date().toISOString()
            };
            await setDoc(userDocRef, {
              fullName: newProfile.fullName,
              email: newProfile.email,
              phone: newProfile.phone,
              savedAddresses: newProfile.savedAddresses,
              isAdmin: newProfile.isAdmin,
              createdAt: newProfile.createdAt
            });
            setUserProfile(newProfile);
          }
        } catch (err) {
          setUserProfile({
            id: currentUser.uid,
            fullName: currentUser.displayName || 'Blessed Customer',
            email: currentUser.email || '',
            isAdmin: isDefaultAdmin,
            savedAddresses: []
          });
        }
      } else {
        setUserProfile(null);
      }
      setAuthLoading(false);
    });

    return unsubscribe;
  }, [useCloudFirestore]);

  const checkCloudflareBackend = async () => {
    setCloudflareStatus((prev) => ({ ...prev, checking: true, error: undefined }));
    try {
      const res = await fetch('/api/health');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      setCloudflareStatus({
        runtime: data.runtime || 'cloudflare-pages-functions',
        d1Connected: Boolean(data.d1Connected),
        checking: false,
        lastChecked: new Date().toLocaleTimeString(),
      });
    } catch (err: any) {
      setCloudflareStatus({
        runtime: 'offline',
        d1Connected: false,
        checking: false,
        lastChecked: new Date().toLocaleTimeString(),
        error: err?.message || 'Unable to reach /api/health',
      });
    }
  };

  // Sync data from Cloudflare Backend (/api/bootstrap)
  useEffect(() => {
    if (dbMode !== 'cloudflare') return;

    let cancelled = false;
    const loadFromCloudflare = async () => {
      setCloudflareStatus((prev) => ({ ...prev, checking: true, error: undefined }));
      try {
        const res = await fetch('/api/bootstrap');
        if (!res.ok) throw new Error(`API returned ${res.status}`);
        const data = await res.json();
        if (cancelled) return;

        setCloudflareStatus({
          runtime: data.runtime || 'cloudflare-pages-functions',
          d1Connected: Boolean(data.d1Connected),
          checking: false,
          lastChecked: new Date().toLocaleTimeString(),
        });

        if (data.runtime === 'cloudflare-workers' && data.d1Connected) {
          const remoteProducts = Array.isArray(data.products) ? data.products : [];
          if (remoteProducts.length === 0) {
            // Auto-seed Cloudflare D1 on first connection
            await fetch('/api/seed', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                products: INITIAL_PRODUCTS,
                settings: INITIAL_SETTINGS,
                coupons: INITIAL_COUPONS,
                testimonials: INITIAL_TESTIMONIALS,
              }),
            }).catch(() => {});
            if (!cancelled) {
              setProducts(INITIAL_PRODUCTS);
              setSettings(INITIAL_SETTINGS);
              setCoupons(INITIAL_COUPONS);
              setTestimonials(INITIAL_TESTIMONIALS);
            }
          } else {
            setProducts(remoteProducts);
            if (Array.isArray(data.orders)) setOrders(data.orders);
            if (data.settings) setSettings(data.settings);
            if (Array.isArray(data.coupons) && data.coupons.length > 0) setCoupons(data.coupons);
            if (Array.isArray(data.testimonials) && data.testimonials.length > 0) setTestimonials(data.testimonials);
            if (Array.isArray(data.contacts)) setContacts(data.contacts);
          }
        }
      } catch (err: any) {
        if (cancelled) return;
        console.warn('Cloudflare API bootstrap fallback:', err?.message);
        setCloudflareStatus({
          runtime: 'offline-fallback',
          d1Connected: false,
          checking: false,
          lastChecked: new Date().toLocaleTimeString(),
          error: err?.message || 'Unable to reach Cloudflare API',
        });
      }
    };

    loadFromCloudflare();
    return () => {
      cancelled = true;
    };
  }, [dbMode]);

  // Sync Products in real-time from Cloud Firestore
  useEffect(() => {
    if (!useCloudFirestore) return;
    const pRef = collection(db, 'products');
    const unsubscribe = onSnapshot(pRef, 
      (snapshot) => {
        if (!snapshot.empty) {
          const items: Product[] = [];
          snapshot.forEach((d) => {
            items.push({ id: d.id, ...d.data() } as Product);
          });
          setProducts(items);
          localStorage.setItem('blessed_local_products', JSON.stringify(items));
        } else if (!hasPendingLocalEdits) {
          setProducts(INITIAL_PRODUCTS);
        }
      }, 
      (err) => {
        console.warn("Product Read permission: reading offline products.", err?.message);
        if (!hasPendingLocalEdits) {
          setProducts(INITIAL_PRODUCTS);
        }
      }
    );
    return unsubscribe;
  }, [useCloudFirestore, hasPendingLocalEdits]);

  // Sync Settings in real-time from Cloud Firestore
  useEffect(() => {
    if (!useCloudFirestore) return;
    const sRef = doc(db, 'settings', 'global');
    const unsubscribe = onSnapshot(sRef, 
      (d) => {
        if (d.exists()) {
          const data = d.data() as StoreSettings;
          setSettings(data);
          localStorage.setItem('blessed_local_settings', JSON.stringify(data));
        } else if (!hasPendingLocalEdits) {
          setSettings(INITIAL_SETTINGS);
        }
      },
      () => {
        if (!hasPendingLocalEdits) {
          setSettings(INITIAL_SETTINGS);
        }
      }
    );
    return unsubscribe;
  }, [useCloudFirestore, hasPendingLocalEdits]);

  // Sync testimonials from Cloud Firestore
  useEffect(() => {
    if (!useCloudFirestore) return;
    const tRef = collection(db, 'testimonials');
    const unsubscribe = onSnapshot(tRef, 
      (snapshot) => {
        if (!snapshot.empty) {
          const list: Testimonial[] = [];
          snapshot.forEach((d) => {
            list.push({ id: d.id, ...d.data() } as Testimonial);
          });
          setTestimonials(list);
          localStorage.setItem('blessed_local_testimonials', JSON.stringify(list));
        } else if (!hasPendingLocalEdits) {
          setTestimonials(INITIAL_TESTIMONIALS);
        }
      },
      () => {
        if (!hasPendingLocalEdits) {
          setTestimonials(INITIAL_TESTIMONIALS);
        }
      }
    );
    return unsubscribe;
  }, [useCloudFirestore, hasPendingLocalEdits]);

  // Sync coupons from Cloud Firestore
  useEffect(() => {
    if (!useCloudFirestore) return;
    const cRef = collection(db, 'coupons');
    const unsubscribe = onSnapshot(cRef,
      (snapshot) => {
        if (!snapshot.empty) {
          const list: Coupon[] = [];
          snapshot.forEach((d) => {
            list.push({ ...d.data() } as Coupon);
          });
          setCoupons(list);
          localStorage.setItem('blessed_local_coupons', JSON.stringify(list));
        } else if (!hasPendingLocalEdits) {
          setCoupons(INITIAL_COUPONS);
        }
      },
      () => {
        if (!hasPendingLocalEdits) {
          setCoupons(INITIAL_COUPONS);
        }
      }
    );
    return unsubscribe;
  }, [useCloudFirestore, hasPendingLocalEdits]);

  // Sync Orders from Cloud Firestore
  useEffect(() => {
    if (!useCloudFirestore) return;
    if (!user) {
      setOrders([]);
      return;
    }

    const oRef = collection(db, 'orders');
    const isAdminUser = user.email?.toLowerCase() === 'ogechukwublessing009@gmail.com' || userProfile?.isAdmin;
    
    const q = isAdminUser 
      ? query(oRef)
      : query(oRef, where('userId', '==', user.uid));

    const unsubscribe = onSnapshot(q,
      (snapshot) => {
        const list: Order[] = [];
        snapshot.forEach((d) => {
          list.push({ id: d.id, ...d.data() } as Order);
        });
        setOrders(list);
      },
      (error) => {
        console.log("Order snapshot connection offline or restricted.");
      }
    );

    return unsubscribe;
  }, [user, userProfile, useCloudFirestore]);

  // Sync Wishlist for signed-in users
  useEffect(() => {
    if (!useCloudFirestore || !user) return;
    const wRef = doc(db, 'wishlists', user.uid);
    const unsubscribe = onSnapshot(wRef,
      (snap) => {
        if (snap.exists()) {
          const data = snap.data();
          if (Array.isArray(data.productIds)) {
            setWishlist(data.productIds);
          }
        }
      },
      () => {}
    );
    return unsubscribe;
  }, [user, useCloudFirestore]);

  // Sync Contacts for admin panel
  useEffect(() => {
    if (!useCloudFirestore) return;
    if (!userProfile?.isAdmin && user?.email?.toLowerCase() !== 'ogechukwublessing009@gmail.com') {
      setContacts([]);
      return;
    }

    const q = query(collection(db, 'contacts'), orderBy('createdAt', 'desc'));
    const unsubscribe = onSnapshot(q, 
      (snapshot) => {
        const list: ContactMessage[] = [];
        snapshot.forEach((dt) => {
          list.push({ id: dt.id, ...dt.data() } as ContactMessage);
        });
        setContacts(list);
      },
      (error) => {
        console.warn("Contact snapshot offline or restricted.");
      }
    );
    return unsubscribe;
  }, [user, userProfile, useCloudFirestore]);

  // AUTH ACTIONS
  const loginWithEmail = async (email: string, pass: string) => {
    if (!useCloudFirestore) {
      const isDefaultAdmin = email.toLowerCase() === 'ogechukwublessing009@gmail.com' || pass === 'admin123';
      const mockUser = {
        uid: isDefaultAdmin ? 'mock-admin-uid-123' : `mock-user-${Date.now()}`,
        email: email,
        displayName: isDefaultAdmin ? 'Blessed Admin' : 'Blessed Customer',
        emailVerified: true
      } as any;
      const mockProfile: UserProfile = {
        id: mockUser.uid,
        fullName: isDefaultAdmin ? 'Blessed Admin' : 'Blessed Customer',
        email: email,
        phone: '+234 801 234 5678',
        savedAddresses: ['1 Main Street, Lagos, Nigeria'],
        isAdmin: isDefaultAdmin,
        createdAt: new Date().toISOString()
      };
      setUser(mockUser);
      setUserProfile(mockProfile);
      localStorage.setItem('blessed_local_user', JSON.stringify(mockUser));
      localStorage.setItem('blessed_local_profile', JSON.stringify(mockProfile));
      return;
    }

    try {
      await signInWithEmailAndPassword(auth, email, pass);
    } catch (err: any) {
      if (
        (err.code === 'auth/invalid-credential' || err.code === 'auth/user-not-found' || err.code === 'auth/operation-not-allowed') &&
        email.toLowerCase() === 'ogechukwublessing009@gmail.com'
      ) {
        throw new Error('Use "Continue with Google" below to sign in with ogechukwublessing009@gmail.com, or create an Email/Password account first.');
      }
      throw new Error(err.message || 'Invalid login details.');
    }
  };

  const registerWithEmail = async (email: string, pass: string, name: string, phone?: string) => {
    if (!useCloudFirestore) {
      const isDefaultAdmin = email.toLowerCase() === 'ogechukwublessing009@gmail.com';
      const mockUser = {
        uid: `mock-user-${Date.now()}`,
        email: email,
        displayName: name,
        emailVerified: true
      } as any;
      const mockProfile: UserProfile = {
        id: mockUser.uid,
        fullName: name,
        email: email,
        phone: phone || '',
        savedAddresses: [],
        isAdmin: isDefaultAdmin,
        createdAt: new Date().toISOString()
      };
      setUser(mockUser);
      setUserProfile(mockProfile);
      localStorage.setItem('blessed_local_user', JSON.stringify(mockUser));
      localStorage.setItem('blessed_local_profile', JSON.stringify(mockProfile));
      return;
    }

    try {
      const cred = await createUserWithEmailAndPassword(auth, email, pass);
      const isDefaultAdmin = email.toLowerCase() === 'ogechukwublessing009@gmail.com';
      const uDoc = doc(db, 'users', cred.user.uid);
      await setDoc(uDoc, {
        fullName: name,
        email,
        phone: phone || '',
        savedAddresses: [],
        isAdmin: isDefaultAdmin,
        createdAt: new Date().toISOString()
      });
    } catch (err: any) {
      throw new Error(err.message || 'Failed to register account.');
    }
  };

  const resetPassword = async (email: string) => {
    if (!useCloudFirestore) {
      alert(`A password reset request was dispatched to ${email}.`);
      return;
    }
    try {
      await sendPasswordResetEmail(auth, email);
    } catch (err: any) {
      throw new Error(err.message || 'Failed to send password reset email.');
    }
  };

  const loginWithGoogle = async () => {
    if (!useCloudFirestore) {
      const mockUser = {
        uid: 'mock-admin-uid-123',
        email: 'ogechukwublessing009@gmail.com',
        displayName: 'Blessed Admin (Google)',
        emailVerified: true
      } as any;
      const mockProfile: UserProfile = {
        id: 'mock-admin-uid-123',
        fullName: 'Blessed Admin (Google)',
        email: 'ogechukwublessing009@gmail.com',
        phone: '+234 801 234 5678',
        savedAddresses: ['1 Main Street, Lagos, Nigeria'],
        isAdmin: true,
        createdAt: new Date().toISOString()
      };
      setUser(mockUser);
      setUserProfile(mockProfile);
      localStorage.setItem('blessed_local_user', JSON.stringify(mockUser));
      localStorage.setItem('blessed_local_profile', JSON.stringify(mockProfile));
      return;
    }

    try {
      const provider = new GoogleAuthProvider();
      await signInWithPopup(auth, provider);
    } catch (err: any) {
      if (err?.code === 'auth/popup-blocked' && typeof window !== 'undefined' && window.self === window.top) {
        await signInWithRedirect(auth, new GoogleAuthProvider());
        return;
      }
      if (err?.code === 'auth/unauthorized-domain') {
        throw new Error(`Add "${window.location.hostname}" to Firebase Console -> Authentication -> Settings -> Authorized domains to enable Google Sign-In on this URL.`);
      }
      throw new Error(err.message || 'Google Authentication cancelled.');
    }
  };

  const logout = async () => {
    if (!useCloudFirestore) {
      setUser(null);
      setUserProfile(null);
      localStorage.removeItem('blessed_local_user');
      localStorage.removeItem('blessed_local_profile');
      return;
    }
    await signOut(auth);
  };

  const updateProfileAddress = async (address: string) => {
    if (!useCloudFirestore) {
      if (!userProfile) return;
      const currentAddresses = userProfile.savedAddresses || [];
      if (!currentAddresses.includes(address)) {
        const updated = [...currentAddresses, address];
        const updatedProfile = { ...userProfile, savedAddresses: updated };
        setUserProfile(updatedProfile);
        localStorage.setItem('blessed_local_profile', JSON.stringify(updatedProfile));
      }
      return;
    }

    if (!user) return;
    try {
      const uDoc = doc(db, 'users', user.uid);
      const currentAddresses = userProfile?.savedAddresses || [];
      if (!currentAddresses.includes(address)) {
        const updated = [...currentAddresses, address];
        await updateDoc(uDoc, { savedAddresses: updated });
        setUserProfile(prev => prev ? { ...prev, savedAddresses: updated } : null);
      }
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `users/${user.uid}`);
    }
  };

  const saveAddress = async (address: string) => {
    await updateProfileAddress(address);
  };

  const updateProfileDetails = async (fullName: string, phone: string) => {
    if (!useCloudFirestore) {
      if (!userProfile) return;
      const updatedProfile = { ...userProfile, fullName, phone };
      setUserProfile(updatedProfile);
      localStorage.setItem('blessed_local_profile', JSON.stringify(updatedProfile));
      return;
    }

    if (!user) return;
    try {
      const uDoc = doc(db, 'users', user.uid);
      await updateDoc(uDoc, { fullName, phone });
      setUserProfile(prev => prev ? { ...prev, fullName, phone } : null);
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `users/${user.uid}`);
    }
  };

  // STOREFRONT CART LOGIC
  const addToCart = (product: Product, quantity = 1) => {
    setCart((prev) => {
      const existingItem = prev.find(item => item.product.id === product.id);
      if (existingItem) {
        return prev.map(item =>
          item.product.id === product.id
            ? { ...item, quantity: Math.min(item.quantity + quantity, product.stockQuantity) }
            : item
        );
      }
      return [...prev, { product, quantity: Math.min(quantity, product.stockQuantity) }];
    });
  };

  const removeFromCart = (productId: string) => {
    setCart(prev => prev.filter(item => item.product.id !== productId));
  };

  const updateCartQuantity = (productId: string, quantity: number) => {
    setCart((prev) =>
      prev.map(item =>
        item.product.id === productId
          ? { ...item, quantity: Math.max(1, Math.min(quantity, item.product.stockQuantity)) }
          : item
      )
    );
  };

  const clearCart = () => {
    setCart([]);
  };

  const toggleWishlist = (productId: string) => {
    setWishlist((prev) => {
      const next = prev.includes(productId)
        ? prev.filter(id => id !== productId)
        : [...prev, productId];
      if (useCloudFirestore && auth.currentUser) {
        setDoc(doc(db, 'wishlists', auth.currentUser.uid), {
          userId: auth.currentUser.uid,
          productIds: next,
          updatedAt: new Date().toISOString()
        }).catch(err => console.warn('Wishlist cloud sync failed:', err));
      }
      return next;
    });
  };

  const applyCoupon = (code: string): Coupon | null => {
    const c = coupons.find(coupon => coupon.code.toUpperCase() === code.trim().toUpperCase() && coupon.active);
    return c || null;
  };

  // SUBMIT ORDER
  const submitOrder = async (orderData: Omit<Order, 'id' | 'createdAt' | 'updatedAt'>): Promise<string> => {
    const generatedId = `order-${Math.floor(100000 + Math.random() * 900000)}`;
    const newOrder = {
      ...orderData,
      id: generatedId,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    if (!useCloudFirestore) {
      const updatedOrders = [newOrder, ...orders];
      setOrders(updatedOrders);
      localStorage.setItem('blessed_local_orders', JSON.stringify(updatedOrders));

      // Subtract stock quantities locally
      const updatedProducts = products.map(p => {
        const matched = orderData.items.find(item => item.productId === p.id);
        if (matched) {
          return {
            ...p,
            stockQuantity: Math.max(0, p.stockQuantity - matched.quantity)
          };
        }
        return p;
      });
      setProducts(updatedProducts);
      localStorage.setItem('blessed_local_products', JSON.stringify(updatedProducts));

      if (useCloudflareD1) {
        await fetch('/api/orders', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(newOrder),
        }).catch(err => console.warn('Cloudflare order sync failed:', err));
      }

      return generatedId;
    }

    try {
      await setDoc(doc(db, 'orders', generatedId), newOrder);
      
      for (const item of orderData.items) {
        const pr = products.find(p => p.id === item.productId);
        if (pr) {
          const updatedStock = Math.max(0, pr.stockQuantity - item.quantity);
          const pDocRef = doc(db, 'products', item.productId);
          await updateDoc(pDocRef, { stockQuantity: updatedStock }).catch(err => {
            console.warn("Failed updating product stock online:", err);
          });
        }
      }
      
      return generatedId;
    } catch (error) {
      handleFirestoreError(error, OperationType.CREATE, `orders/${generatedId}`);
      return generatedId;
    }
  };

  const submitReview = async (productId: string, rating: number, content: string) => {
    const pr = products.find(p => p.id === productId);
    if (!pr) return;

    const newReview = {
      id: `rev-${Date.now()}`,
      reviewerName: userProfile?.fullName || 'Anonymous Customer',
      reviewerEmail: user?.email || 'guest@example.com',
      rating,
      content,
      date: new Date().toISOString().split('T')[0]
    };

    const updatedReviews = [...(pr.reviews || []), newReview];
    const totalRating = updatedReviews.reduce((sum, rev) => sum + rev.rating, 0);
    const newAverage = parseFloat((totalRating / updatedReviews.length).toFixed(1));

    if (!useCloudFirestore) {
      const updatedProducts = products.map(p => p.id === productId ? { ...p, reviews: updatedReviews, rating: newAverage } : p);
      setProducts(updatedProducts);
      localStorage.setItem('blessed_local_products', JSON.stringify(updatedProducts));
      if (useCloudflareD1) {
        await fetch(`/api/products/${encodeURIComponent(productId)}/reviews`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ reviews: updatedReviews, rating: newAverage }),
        }).catch(err => console.warn('Cloudflare review sync failed:', err));
      }
      return;
    }

    try {
      await updateDoc(doc(db, 'products', productId), {
        reviews: updatedReviews,
        rating: newAverage
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `products/${productId}`);
    }
  };

  const ensureFirestoreAdminWrite = () => {
    const current = auth.currentUser;
    if (!current) {
      const msg = 'Please sign in with Google (ogechukwublessing009@gmail.com) so your changes save to the cloud and sync across your phone and computer.';
      alert(msg);
      throw new Error(msg);
    }
    if (current.email?.toLowerCase() !== 'ogechukwublessing009@gmail.com') {
      const msg = `Signed in as ${current.email}. Only the administrator account (ogechukwublessing009@gmail.com) can save catalog or store changes.`;
      alert(msg);
      throw new Error(msg);
    }
    if (!current.emailVerified) {
      const msg = 'Your account email is not verified for cloud database writes. Please sign out and sign in using "Continue with Google" with ogechukwublessing009@gmail.com.';
      alert(msg);
      throw new Error(msg);
    }
  };

  // ADMIN OPERATIONS
  const addProduct = async (productData: Omit<Product, 'id' | 'reviews' | 'rating'>) => {
    const subSlug = sanitizeDocId(productData.subcategory.toLowerCase(), 'item');
    const id = `prod-${subSlug}-${Math.floor(1000 + Math.random() * 9000)}`;
    const completeProduct: Product = stripUndefined({
      ...productData,
      id,
      rating: 4.5,
      reviews: []
    });

    if (!useCloudFirestore) {
      const updated = [completeProduct, ...products];
      setProducts(updated);
      localStorage.setItem('blessed_local_products', JSON.stringify(updated));
      if (dbMode === 'local') {
        localStorage.removeItem('blessed_cloud_synced_at');
        setHasPendingLocalEdits(true);
      }
      if (useCloudflareD1) {
        const res = await fetch('/api/products', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(completeProduct),
        });
        if (!res.ok) throw new Error('Failed to save product to Cloudflare D1');
      }
      return;
    }

    ensureFirestoreAdminWrite();
    try {
      await setDoc(doc(db, 'products', id), completeProduct);
      const updated = [completeProduct, ...products];
      localStorage.setItem('blessed_local_products', JSON.stringify(updated));
      localStorage.setItem('blessed_cloud_synced_at', new Date().toISOString());
    } catch (error) {
      handleFirestoreError(error, OperationType.CREATE, `products/${id}`);
    }
  };

  const editProduct = async (updatedProduct: Product) => {
    const cleanId = sanitizeDocId(updatedProduct.id, `prod-${Date.now()}`);
    const cleanProduct = stripUndefined({ ...updatedProduct, id: cleanId });

    if (!useCloudFirestore) {
      const updated = products.map(p => p.id === cleanProduct.id ? cleanProduct : p);
      setProducts(updated);
      localStorage.setItem('blessed_local_products', JSON.stringify(updated));
      if (dbMode === 'local') {
        localStorage.removeItem('blessed_cloud_synced_at');
        setHasPendingLocalEdits(true);
      }
      if (useCloudflareD1) {
        const res = await fetch(`/api/products/${encodeURIComponent(cleanProduct.id)}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(cleanProduct),
        });
        if (!res.ok) throw new Error('Failed to update product in Cloudflare D1');
      }
      return;
    }

    ensureFirestoreAdminWrite();
    try {
      await setDoc(doc(db, 'products', cleanProduct.id), cleanProduct);
      const updated = products.map(p => p.id === cleanProduct.id ? cleanProduct : p);
      localStorage.setItem('blessed_local_products', JSON.stringify(updated));
      localStorage.setItem('blessed_cloud_synced_at', new Date().toISOString());
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `products/${cleanProduct.id}`);
    }
  };

  const deleteProduct = async (productId: string) => {
    if (!useCloudFirestore) {
      const updated = products.filter(p => p.id !== productId);
      setProducts(updated);
      localStorage.setItem('blessed_local_products', JSON.stringify(updated));
      if (useCloudflareD1) {
        const res = await fetch(`/api/products/${encodeURIComponent(productId)}`, {
          method: 'DELETE',
        });
        if (!res.ok) throw new Error('Failed to delete product in Cloudflare D1');
      }
      return;
    }

    ensureFirestoreAdminWrite();
    try {
      await deleteDoc(doc(db, 'products', productId));
    } catch (error) {
      handleFirestoreError(error, OperationType.DELETE, `products/${productId}`);
    }
  };

  const updateOrderStatus = async (orderId: string, status: string) => {
    if (!useCloudFirestore) {
      const updated = orders.map(o => o.id === orderId ? { ...o, orderStatus: status, updatedAt: new Date().toISOString() } : o);
      setOrders(updated);
      localStorage.setItem('blessed_local_orders', JSON.stringify(updated));
      if (useCloudflareD1) {
        await fetch(`/api/orders/${encodeURIComponent(orderId)}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ orderStatus: status }),
        });
      }
      return;
    }

    ensureFirestoreAdminWrite();
    try {
      await updateDoc(doc(db, 'orders', orderId), {
        orderStatus: status,
        updatedAt: new Date().toISOString()
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `orders/${orderId}`);
    }
  };

  const updateOrderPaymentStatus = async (orderId: string, status: 'paid' | 'pending_confirmation' | 'unpaid') => {
    if (!useCloudFirestore) {
      const updated = orders.map(o => o.id === orderId ? { ...o, paymentStatus: status, updatedAt: new Date().toISOString() } : o);
      setOrders(updated);
      localStorage.setItem('blessed_local_orders', JSON.stringify(updated));
      if (useCloudflareD1) {
        await fetch(`/api/orders/${encodeURIComponent(orderId)}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ paymentStatus: status }),
        });
      }
      return;
    }

    ensureFirestoreAdminWrite();
    try {
      await updateDoc(doc(db, 'orders', orderId), {
        paymentStatus: status,
        updatedAt: new Date().toISOString()
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `orders/${orderId}`);
    }
  };

  const updateSettings = async (newSettings: StoreSettings) => {
    const cleanSettings = stripUndefined(newSettings);
    if (!useCloudFirestore) {
      setSettings(cleanSettings);
      localStorage.setItem('blessed_local_settings', JSON.stringify(cleanSettings));
      if (dbMode === 'local') {
        localStorage.removeItem('blessed_cloud_synced_at');
        setHasPendingLocalEdits(true);
      }
      if (useCloudflareD1) {
        const res = await fetch('/api/settings', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(cleanSettings),
        });
        if (!res.ok) throw new Error('Failed to update settings in Cloudflare D1');
      }
      return;
    }

    ensureFirestoreAdminWrite();
    try {
      await setDoc(doc(db, 'settings', 'global'), cleanSettings);
      setSettings(cleanSettings);
      localStorage.setItem('blessed_local_settings', JSON.stringify(cleanSettings));
      localStorage.setItem('blessed_cloud_synced_at', new Date().toISOString());
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, 'settings/global');
    }
  };

  const addTestimonial = async (t: Omit<Testimonial, 'id' | 'createdAt'>) => {
    const id = `tst-${Date.now()}`;
    const item: Testimonial = {
      ...t,
      id,
      createdAt: new Date().toISOString()
    };

    if (!useCloudFirestore) {
      const updated = [item, ...testimonials];
      setTestimonials(updated);
      localStorage.setItem('blessed_local_testimonials', JSON.stringify(updated));
      if (useCloudflareD1) {
        await fetch('/api/testimonials', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(item),
        });
      }
      return;
    }

    ensureFirestoreAdminWrite();
    try {
      await setDoc(doc(db, 'testimonials', id), item);
    } catch (error) {
      handleFirestoreError(error, OperationType.CREATE, `testimonials/${id}`);
    }
  };

  const deleteTestimonial = async (id: string) => {
    if (!useCloudFirestore) {
      const updated = testimonials.filter(t => t.id !== id);
      setTestimonials(updated);
      localStorage.setItem('blessed_local_testimonials', JSON.stringify(updated));
      if (useCloudflareD1) {
        await fetch(`/api/testimonials/${encodeURIComponent(id)}`, {
          method: 'DELETE',
        });
      }
      return;
    }

    ensureFirestoreAdminWrite();
    try {
      await deleteDoc(doc(db, 'testimonials', id));
    } catch (error) {
      handleFirestoreError(error, OperationType.DELETE, `testimonials/${id}`);
    }
  };

  const addCoupon = async (c: Coupon) => {
    const cleanCode = sanitizeDocId(c.code.toUpperCase(), `COUPON-${Date.now()}`);
    const cleanCoupon: Coupon = stripUndefined({ ...c, code: cleanCode });

    if (!useCloudFirestore) {
      const updated = [cleanCoupon, ...coupons.filter(co => co.code.toUpperCase() !== cleanCode)];
      setCoupons(updated);
      localStorage.setItem('blessed_local_coupons', JSON.stringify(updated));
      if (dbMode === 'local') {
        localStorage.removeItem('blessed_cloud_synced_at');
        setHasPendingLocalEdits(true);
      }
      if (useCloudflareD1) {
        await fetch('/api/coupons', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(cleanCoupon),
        });
      }
      return;
    }

    ensureFirestoreAdminWrite();
    try {
      await setDoc(doc(db, 'coupons', cleanCode), cleanCoupon);
      localStorage.setItem('blessed_cloud_synced_at', new Date().toISOString());
    } catch (error) {
      handleFirestoreError(error, OperationType.CREATE, `coupons/${cleanCode}`);
    }
  };

  const deleteCoupon = async (code: string) => {
    if (!useCloudFirestore) {
      const updated = coupons.filter(c => c.code.toUpperCase() !== code.toUpperCase());
      setCoupons(updated);
      localStorage.setItem('blessed_local_coupons', JSON.stringify(updated));
      if (useCloudflareD1) {
        await fetch(`/api/coupons/${encodeURIComponent(code)}`, {
          method: 'DELETE',
        });
      }
      return;
    }

    ensureFirestoreAdminWrite();
    try {
      await deleteDoc(doc(db, 'coupons', code.toUpperCase()));
    } catch (error) {
      handleFirestoreError(error, OperationType.DELETE, `coupons/${code}`);
    }
  };

  const submitContactMessage = async (msg: Omit<ContactMessage, 'id' | 'createdAt' | 'status'>) => {
    const id = `contact-${Date.now()}`;
    const record: ContactMessage = {
      ...msg,
      id,
      createdAt: new Date().toISOString(),
      status: 'Unread'
    };

    if (!useCloudFirestore) {
      const updated = [record, ...contacts];
      setContacts(updated);
      localStorage.setItem('blessed_local_contacts', JSON.stringify(updated));
      if (useCloudflareD1) {
        await fetch('/api/contacts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(record),
        }).catch(err => console.warn('Cloudflare submitContactMessage failed:', err));
      }
      return;
    }

    try {
      await setDoc(doc(db, 'contacts', id), record);
    } catch (error) {
      handleFirestoreError(error, OperationType.CREATE, `contacts/${id}`);
    }
  };

  const updateContactStatus = async (id: string, status: 'Unread' | 'Read' | 'Resolved') => {
    if (!useCloudFirestore) {
      const updated = contacts.map(c => c.id === id ? { ...c, status } : c);
      setContacts(updated);
      localStorage.setItem('blessed_local_contacts', JSON.stringify(updated));
      if (useCloudflareD1) {
        await fetch(`/api/contacts/${encodeURIComponent(id)}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ status }),
        });
      }
      return;
    }

    ensureFirestoreAdminWrite();
    try {
      await updateDoc(doc(db, 'contacts', id), { status });
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `contacts/${id}`);
    }
  };

  const syncLocalToCloud = async (options?: { silent?: boolean }) => {
    const savedProducts = localStorage.getItem('blessed_local_products');
    const savedSettings = localStorage.getItem('blessed_local_settings');
    const savedCoupons = localStorage.getItem('blessed_local_coupons');
    const savedTestimonials = localStorage.getItem('blessed_local_testimonials');

    const localProducts: Product[] = savedProducts ? JSON.parse(savedProducts) : products;
    const localSettings: StoreSettings = savedSettings ? JSON.parse(savedSettings) : settings;
    const localCoupons: Coupon[] = savedCoupons ? JSON.parse(savedCoupons) : coupons;
    const localTestimonials: Testimonial[] = savedTestimonials ? JSON.parse(savedTestimonials) : testimonials;

    if (useCloudflareD1) {
      const res = await fetch('/api/seed', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          products: localProducts,
          settings: localSettings,
          coupons: localCoupons,
          testimonials: localTestimonials,
        }),
      });
      if (!res.ok) throw new Error('Failed syncing local edits to Cloudflare D1.');
      localStorage.setItem('blessed_cloud_synced_at', new Date().toISOString());
      setHasPendingLocalEdits(false);
      if (!options?.silent) {
        alert('All local edits synced to Cloudflare D1 and are now live on all devices!');
      }
      return;
    }

    ensureFirestoreAdminWrite();
    try {
      for (const p of localProducts) {
        const cleanId = sanitizeDocId(p.id, `prod-${Date.now()}`);
        await setDoc(doc(db, 'products', cleanId), stripUndefined({ ...p, id: cleanId }));
      }
      await setDoc(doc(db, 'settings', 'global'), stripUndefined(localSettings));
      for (const t of localTestimonials) {
        const cleanId = sanitizeDocId(t.id, `tst-${Date.now()}`);
        await setDoc(doc(db, 'testimonials', cleanId), stripUndefined({ ...t, id: cleanId }));
      }
      for (const c of localCoupons) {
        const cleanCode = sanitizeDocId(c.code.toUpperCase(), `COUPON-${Date.now()}`);
        await setDoc(doc(db, 'coupons', cleanCode), stripUndefined({ ...c, code: cleanCode }));
      }
      localStorage.setItem('blessed_cloud_synced_at', new Date().toISOString());
      setHasPendingLocalEdits(false);
      if (!options?.silent) {
        alert('All local edits synced to Cloud Firestore! Refresh your phone to see every update.');
      }
    } catch (error: any) {
      console.error('Sync local to cloud failed:', error);
      if (!options?.silent) {
        alert(`Sync failed: ${error?.message || 'Please ensure you are signed in with ogechukwublessing009@gmail.com'}`);
      }
    }
  };

  // Auto-sync any pending desktop localStorage edits as soon as the verified admin signs in
  useEffect(() => {
    if (
      useCloudFirestore &&
      hasPendingLocalEdits &&
      user &&
      user.email?.toLowerCase() === 'ogechukwublessing009@gmail.com' &&
      user.emailVerified &&
      !autoSyncAttemptedRef.current
    ) {
      autoSyncAttemptedRef.current = true;
      syncLocalToCloud({ silent: true }).catch((err) => {
        console.warn('Auto-sync local edits deferred:', err?.message);
      });
    }
  }, [useCloudFirestore, hasPendingLocalEdits, user]);

  const seedDatabase = async () => {
    if (useCloudflareD1) {
      try {
        const res = await fetch('/api/seed', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            products: INITIAL_PRODUCTS,
            settings: INITIAL_SETTINGS,
            coupons: INITIAL_COUPONS,
            testimonials: INITIAL_TESTIMONIALS,
          }),
        });
        if (!res.ok) {
          const errData = await res.json().catch(() => ({}));
          throw new Error(errData.error || `HTTP ${res.status}`);
        }
        setProducts(INITIAL_PRODUCTS);
        setSettings(INITIAL_SETTINGS);
        setCoupons(INITIAL_COUPONS);
        setTestimonials(INITIAL_TESTIMONIALS);
        await checkCloudflareBackend();
        alert("Cloudflare D1 backend tables seeded successfully!");
      } catch (err: any) {
        alert(`Cloudflare seed note: ${err?.message || 'D1 binding not yet attached'}`);
      }
      return;
    }

    if (dbMode === 'local') {
      localStorage.setItem('blessed_local_products', JSON.stringify(INITIAL_PRODUCTS));
      localStorage.setItem('blessed_local_orders', JSON.stringify([]));
      localStorage.setItem('blessed_local_settings', JSON.stringify(INITIAL_SETTINGS));
      localStorage.setItem('blessed_local_coupons', JSON.stringify(INITIAL_COUPONS));
      localStorage.setItem('blessed_local_testimonials', JSON.stringify(INITIAL_TESTIMONIALS));
      localStorage.setItem('blessed_local_contacts', JSON.stringify([]));

      setProducts(INITIAL_PRODUCTS);
      setOrders([]);
      setSettings(INITIAL_SETTINGS);
      setCoupons(INITIAL_COUPONS);
      setTestimonials(INITIAL_TESTIMONIALS);
      setContacts([]);
      alert("Local sandbox database has been fully recompiled and re-seeded back to standard settings!");
      return;
    }

    ensureFirestoreAdminWrite();
    try {
      console.log("Seeding Database collections...");
      for (const p of INITIAL_PRODUCTS) {
        await setDoc(doc(db, 'products', p.id), p);
      }
      await setDoc(doc(db, 'settings', 'global'), INITIAL_SETTINGS);
      for (const t of INITIAL_TESTIMONIALS) {
        await setDoc(doc(db, 'testimonials', t.id), t);
      }
      for (const c of INITIAL_COUPONS) {
        await setDoc(doc(db, 'coupons', c.code.toUpperCase()), c);
      }
      console.log("Database seeded successfully!");
      alert("Cloud database seeded successfully!");
    } catch (error) {
      console.error("Database seeding encountered error:", error);
      alert("Cloud Database seeding failed. Ensure you are signed in with ogechukwublessing009@gmail.com.");
    }
  };

  return (
    <AppContext.Provider value={{
      user,
      userProfile,
      authLoading,
      products,
      orders,
      testimonials,
      coupons,
      settings,
      cart,
      wishlist,
      contacts,
      dbMode,
      setDbMode,
      effectiveCloudEngine,
      hasPendingLocalEdits,
      cloudflareStatus,
      checkCloudflareBackend,
      syncLocalToCloud,
      loginWithEmail,
      registerWithEmail,
      resetPassword,
      loginWithGoogle,
      logout,
      updateProfileAddress,
      saveAddress,
      updateProfileDetails,
      addToCart,
      removeFromCart,
      updateCartQuantity,
      clearCart,
      toggleWishlist,
      applyCoupon,
      submitOrder,
      submitReview,
      addProduct,
      editProduct,
      deleteProduct,
      updateOrderStatus,
      updateOrderPaymentStatus,
      updateSettings,
      seedDatabase,
      addTestimonial,
      deleteTestimonial,
      addCoupon,
      deleteCoupon,
      submitContactMessage,
      updateContactStatus
    }}>
      {children}
    </AppContext.Provider>
  );
};

export const useApp = () => {
  const context = useContext(AppContext);
  if (context === undefined) {
    throw new Error('useApp must be used inside an AppProvider');
  }
  return context;
};
