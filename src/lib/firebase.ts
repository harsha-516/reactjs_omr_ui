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
  deleteDoc,
  writeBatch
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

// Setup Publish (per-student results) schema methods (Firestore)
export interface SubjectRange {
  name: string
  from: number
  to: number
}

interface StudentDoc {
  id: string
  studentId: string
  name: string
  admissionNo: string
}

// Matches by admissionNo alone (no school scoping — single-school setup for now).
// Backfills a missing `studentId` field (own doc id) so parent app matching works,
// and creates a stub student doc if none exists yet for this admission number.
async function findOrCreateStudentByAdmissionNo(admissionNo: string): Promise<StudentDoc> {
  const studentsCol = collection(db, 'students')
  const existingQuery = query(studentsCol, where('admissionNo', '==', admissionNo))
  const snap = await getDocs(existingQuery)

  if (!snap.empty) {
    const docSnap = snap.docs[0]
    const data = docSnap.data() as Record<string, unknown>
    let studentId = String(data.studentId ?? '').trim()
    if (!studentId) {
      studentId = docSnap.id
      await updateDoc(docSnap.ref, { studentId })
    }
    return {
      id: docSnap.id,
      studentId,
      name: String(data.name ?? '').trim() || `Student ${admissionNo}`,
      admissionNo
    }
  }

  const newDocRef = await addDoc(studentsCol, {
    admissionNo,
    name: `Student ${admissionNo}`,
    phoneNumber: '',
    rollNo: admissionNo,
    class: '',
    sectionId: '',
    schoolCode: '',
    studentId: '',
    parentIds: []
  })
  await updateDoc(newDocRef, { studentId: newDocRef.id })
  return { id: newDocRef.id, studentId: newDocRef.id, name: `Student ${admissionNo}`, admissionNo }
}

// Pushes the full CSV onto the test doc (existing behavior) AND writes one
// `results` doc per student, matched/created by admissionNo (CSV's Roll_no),
// with per-question fields named `${subject}_Q${n}` valued 'R' for correct
// or the marked letter for wrong/blank, per the parent app's expected schema.
export async function publishTestResults(
  testId: string,
  testName: string,
  csvData: Record<string, string | number>[],
  subjectRanges: SubjectRange[]
): Promise<{ studentsProcessed: number }> {
  const questionToSubject = new Map<number, string>()
  for (const range of subjectRanges) {
    for (let q = range.from; q <= range.to; q++) {
      questionToSubject.set(q, range.name)
    }
  }

  const keyRow = csvData.find(row => row.Rank === 'Key')
  const studentRows = csvData.filter(row => row.Rank !== 'Key')

  const batch = writeBatch(db)
  let processed = 0

  for (const row of studentRows) {
    const admissionNo = String(row.Roll_no ?? '').trim()
    if (!admissionNo) continue

    const student = await findOrCreateStudentByAdmissionNo(admissionNo)

    const resultDoc: Record<string, string> = {
      studentId: student.studentId,
      name: student.name,
      testId,
      testName
    }

    for (const [key, value] of Object.entries(row)) {
      const match = key.match(/^q(\d+)$/i)
      if (!match) continue
      const qNum = parseInt(match[1], 10)
      const subject = questionToSubject.get(qNum)
      if (!subject) continue
      const studentAnswer = String(value ?? '').trim().toUpperCase()
      const correctAnswer = String(keyRow?.[key] ?? '').trim().toUpperCase()
      resultDoc[`${subject}_Q${qNum}`] = studentAnswer && studentAnswer === correctAnswer ? 'R' : studentAnswer
    }

    const resultRef = doc(db, 'results', `${testId}_${student.studentId}`)
    batch.set(resultRef, resultDoc, { merge: true })
    processed++
  }

  batch.update(doc(db, 'tests', testId), {
    csvData,
    status: 'completed',
    updatedAt: new Date().toISOString()
  })

  await batch.commit()
  return { studentsProcessed: processed }
}
