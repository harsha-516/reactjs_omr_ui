import { initializeApp } from 'firebase/app'
import { getAuth, GoogleAuthProvider } from 'firebase/auth'
import { 
  getFirestore, 
  doc, 
  getDoc, 
  setDoc, 
  addDoc, 
  collection, 
  query, 
  where, 
  getDocs, 
  updateDoc, 
  deleteDoc 
} from 'firebase/firestore'
import { SettingsData, TestData } from '../types'

// Use placeholder or environment variables
const firebaseConfig = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY || 'AIzaSy_YOUR_API_KEY',
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN || 'your-project.firebaseapp.com',
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID || 'your-project',
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET || 'your-project.appspot.com',
  messagingSenderId: import.meta.env.VITE_FIREBASE_SENDER_ID || '1234567890',
  appId: import.meta.env.VITE_FIREBASE_APP_ID || '1:1234567890:web:abcdef123456'
}

const app = initializeApp(firebaseConfig)
export const auth = getAuth(app)
export const googleProvider = new GoogleAuthProvider()
export const db = getFirestore(app)

// Setup settings schema methods (Firestore)
export async function getSettings(userId: string): Promise<SettingsData | null> {
  const docRef = doc(db, 'settings', userId)
  const docSnap = await getDoc(docRef)
  if (docSnap.exists()) {
    return docSnap.data() as SettingsData
  }
  return null
}

export async function saveSettings(userId: string, data: SettingsData): Promise<void> {
  const docRef = doc(db, 'settings', userId)
  await setDoc(docRef, {
    ...data,
    updatedAt: new Date().toISOString()
  }, { merge: true })
}

// Setup Tests schema methods (Firestore)
export async function createTest(
  userId: string,
  data: Omit<TestData, 'userId' | 'status' | 'pdfPages' | 'csvData'>
): Promise<string> {
  const testsCol = collection(db, 'tests')
  const docRef = await addDoc(testsCol, {
    ...data,
    userId,
    status: 'draft',
    pdfPages: 0,
    csvData: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  })
  return docRef.id
}

export async function getTests(userId: string): Promise<TestData[]> {
  const testsCol = collection(db, 'tests')
  const q = query(testsCol, where('userId', '==', userId))
  const snapshot = await getDocs(q)
  
  const tests: TestData[] = []
  snapshot.forEach((doc) => {
    tests.push({ id: doc.id, ...doc.data() } as TestData)
  })

  // Sort descending by createdAt
  return tests.sort((a, b) => {
    return new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime()
  })
}

export async function getTest(userId: string, id: string): Promise<TestData | null> {
  const docRef = doc(db, 'tests', id)
  const docSnap = await getDoc(docRef)
  if (docSnap.exists() && docSnap.data().userId === userId) {
    return { id: docSnap.id, ...docSnap.data() } as TestData
  }
  return null
}

export async function updateTest(userId: string, id: string, data: Partial<TestData>): Promise<void> {
  const docRef = doc(db, 'tests', id)
  await updateDoc(docRef, {
    ...data,
    updatedAt: new Date().toISOString()
  })
}

export async function deleteTest(userId: string, id: string): Promise<void> {
  const docRef = doc(db, 'tests', id)
  await deleteDoc(docRef)
}
