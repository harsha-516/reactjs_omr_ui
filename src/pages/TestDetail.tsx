import { useState, useEffect, useRef, JSX, useCallback, useMemo } from 'react'
import { useParams, Link } from 'react-router-dom'
import { useAuth } from '../contexts/AuthContext'
import { useToast } from '../contexts/ToastContext'
import { getTest, updateTest, getSettings, publishTestResults, SubjectRange } from '../lib/firebase'
import { getDirectoryHandle, verifyPermission, clearDirectory, copyDirectoryContents, saveBase64ToImage, readFirstCsvFile } from '../lib/fs'
import { TestData, SettingsData } from '../types'
import * as pdfjsLib from 'pdfjs-dist'
import Papa from 'papaparse'

// Set worker path
pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
  'pdfjs-dist/build/pdf.worker.min.mjs',
  import.meta.url
).toString()

export function TestDetail(): JSX.Element {
  const { id } = useParams()
  const { user } = useAuth()
  const { addToast } = useToast()

  const [test, setTest] = useState<TestData | null>(null)
  const [settings, setSettings] = useState<SettingsData | null>(null)
  const [loading, setLoading] = useState<boolean>(true)
  const [step, setStep] = useState<string>('upload') // upload | converting | ready | running | complete
  const [pagesCount, setPagesCount] = useState<number>(0)
  const [csvData, setCsvData] = useState<Record<string, string | number>[]>([])
  const [pythonCmd, setPythonCmd] = useState<string>('')
  const [copied, setCopied] = useState(false)
  const [isPushing, setIsPushing] = useState(false)
  const [hasPushed, setHasPushed] = useState(false)
  const [subjectRanges, setSubjectRanges] = useState<SubjectRange[]>([{ name: '', from: 1, to: 1 }])

  const fileInputRef = useRef<HTMLInputElement>(null)

  const loadData = useCallback(async (): Promise<void> => {
    if (!user || !id) return
    try {
      const testData = await getTest(user.uid, id)
      const settingsData = await getSettings(user.uid)
      setTest(testData)
      setSettings(settingsData)
      if (testData?.status === 'completed' && testData.csvData) {
        setCsvData(testData.csvData)
        setHasPushed(true)
        setStep('complete')
      } else if (testData?.pdfPages && testData.pdfPages > 0) {
        setPagesCount(testData.pdfPages)
        const cmd = settingsData?.pythonCommand
          ?.replace('[--inputDir]', `"${testData.inputDir}"`)
          ?.replace('[--outputDir]', `"${testData.outputDir}"`) || ''
        setPythonCmd(cmd)
        setStep('running')
      }
    } catch (err) {
      console.error(err)
      addToast('Failed to load data', 'error')
    } finally {
      setLoading(false)
    }
  }, [user, id, addToast])

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (user && id) loadData()
  }, [user, id, loadData])

  async function handlePreFileSelect(): Promise<void> {
    if (!test || !settings) return
    try {
      const inputHandle = await getDirectoryHandle('dir_handle_inputDir')
      const outputHandle = await getDirectoryHandle('dir_handle_outputDir')
      const templatesHandle = await getDirectoryHandle('dir_handle_templatesDir')

      if (!inputHandle || !outputHandle || !templatesHandle) {
        addToast('Please select all directories in Settings first.', 'error')
        return
      }

      if (!(await verifyPermission(inputHandle)) || !(await verifyPermission(outputHandle)) || !(await verifyPermission(templatesHandle, false))) {
        addToast('Please grant folder permissions in the browser prompt.', 'error')
        return
      }

      // Permissions granted, open file selector
      fileInputRef.current?.click()
    } catch (err: unknown) {
      console.error(err)
      addToast(
        'Error requesting permissions: ' + (err instanceof Error ? err.message : String(err)),
        'error'
      )
    }
  }

  async function handleFileSelect(e: React.ChangeEvent<HTMLInputElement>): Promise<void> {
    if (!test || !settings) return
    const file = e.target.files?.[0]
    if (!file) return

    setStep('converting')
    try {
      const arrayBuffer = await file.arrayBuffer()

      const inputHandle = await getDirectoryHandle('dir_handle_inputDir')
      const outputHandle = await getDirectoryHandle('dir_handle_outputDir')
      const templatesHandle = await getDirectoryHandle('dir_handle_templatesDir')

      if (!inputHandle || !outputHandle || !templatesHandle) {
        throw new Error('Please select all directories in Settings first.')
      }

      const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise
      const numPages = pdf.numPages
      setPagesCount(numPages)

      // Clear input and output directories for fresh run
      await clearDirectory(inputHandle)
      await clearDirectory(outputHandle)

      // Copy template files to input dir
      if (test.templateFolder) {
        const specificTemplateHandle = await templatesHandle.getDirectoryHandle(test.templateFolder)
        await copyDirectoryContents(specificTemplateHandle, inputHandle, ['input', 'output'])
      }

      // Ensure a dummy answer_key.csv exists so the Python script doesn't crash on validation
      // when the user is trying to run the two-step answer key generation workflow.
      try {
        await inputHandle.getFileHandle('answer_key.csv')
      } catch (e) {
        const dummyKeyHandle = await inputHandle.getFileHandle('answer_key.csv', { create: true })
        const writable = await dummyKeyHandle.createWritable()
        await writable.write("") 
        await writable.close()
      }

      for (let i = 1; i <= numPages; i++) {
        const page = await pdf.getPage(i)
        const viewport = page.getViewport({ scale: 2.0 })
        const canvas = document.createElement('canvas')
        const context = canvas.getContext('2d')
        if (!context) throw new Error('Could not get 2d context')
        canvas.height = viewport.height
        canvas.width = viewport.width

        // @ts-expect-error pdfjs-dist types mismatch with canvasContext
        await page.render({ canvasContext: context, viewport }).promise
        const base64Data = canvas.toDataURL('image/png')
        const safeTestName = test.name.replace(/[^a-zA-Z0-9_-]/g, '_')
        await saveBase64ToImage(inputHandle, `${safeTestName}_page_${i}.png`, base64Data)
      }

      await updateTest(user.uid, id!, { pdfPages: numPages })

      // Build the python command for display
      const cmd = settings.pythonCommand
        .replace('[--inputDir]', `"${test.inputDir}"`)
        .replace('[--outputDir]', `"${test.outputDir}"`)
      setPythonCmd(cmd)

      addToast(`PDF converted & files saved: ${numPages} pages`, 'success')
      setStep('running')
    } catch (err: unknown) {
      console.error(err)
      addToast(
        'Error processing PDF: ' + (err instanceof Error ? err.message : String(err)),
        'error'
      )
      setStep('upload')
    }
  }

  function handleCopyCommand(): void {
    navigator.clipboard.writeText(pythonCmd)
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

  async function handleGenerateAnswerKey(): Promise<void> {
    try {
      const outputHandle = await getDirectoryHandle('dir_handle_outputDir')
      const inputHandle = await getDirectoryHandle('dir_handle_inputDir')
      if (!outputHandle || !inputHandle) throw new Error('Folders not configured.')
      if (!(await verifyPermission(outputHandle, false))) throw new Error('Permission denied to read output folder.')
      if (!(await verifyPermission(inputHandle, true))) throw new Error('Permission denied to write to input folder.')

      let resultsFile: File | null = null
      try {
        const resultsDir = await outputHandle.getDirectoryHandle('Results')
        // @ts-expect-error values() async iterator
        for await (const entry of resultsDir.values()) {
          if (entry.kind === 'file' && entry.name.endsWith('.csv') && entry.name.startsWith('Results')) {
            resultsFile = await (entry as FileSystemFileHandle).getFile()
            break
          }
        }
      } catch (e) {
        console.warn("Could not find Results directory or CSV", e)
      }

      if (!resultsFile) {
        throw new Error('Results.csv not found. Did you run the Python script yet?')
      }

      Papa.parse<Record<string, string | number>>(resultsFile, {
        header: true,
        skipEmptyLines: true,
        complete: async (results) => {
          // Find the row corresponding to page_1
          // Find the row corresponding to page_1 for this specific test
          const safeTestName = test.name.replace(/[^a-zA-Z0-9_-]/g, '_')
          const page1Row = results.data.find((row) => {
            return Object.values(row).some(
              (val) => typeof val === 'string' && val.includes(`${safeTestName}_page_1`)
            )
          })

          if (!page1Row) {
            addToast('Could not find data for page_1 in the python results.', 'error')
            return
          }

          // OMRChecker expects a 2-column CSV (question, answer) with NO headers.
          // We must filter out internal tracking columns from the Results.
          const ignoredKeys = ['file_id', 'input_path', 'output_path', 'score', 'image_name', 'Roll_no']
          const csvData = Object.entries(page1Row)
            .filter(([key, value]) => !ignoredKeys.includes(key) && value !== '' && value !== null && value !== undefined)
            .map(([key, value]) => [key, value])

          // Generate CSV string without headers
          const csvString = Papa.unparse(csvData, { header: false })

          // Write to answer_key.csv in the INPUT directory
          const fileHandle = await inputHandle.getFileHandle('answer_key.csv', { create: true })
          const writable = await fileHandle.createWritable()
          await writable.write(csvString)
          await writable.close()
          
          // Removed clearDirectory(outputHandle) to keep old results.
          // The duplicates will be removed in handleReadCsv physically.

          addToast('Answer key successfully created! Please re-run the Python command.', 'success')
        },
        error: (err: Error) => {
          addToast('Error reading Python results: ' + err.message, 'error')
        }
      })
    } catch (err: unknown) {
      console.error(err)
      addToast('Error generating answer key: ' + (err instanceof Error ? err.message : String(err)), 'error')
    }
  }

  async function handleReadCsv(): Promise<void> {
    try {
      const outputHandle = await getDirectoryHandle('dir_handle_outputDir')
      if (!outputHandle) throw new Error('No output folder selected in Settings.')
      if (!(await verifyPermission(outputHandle, true))) throw new Error('Permission denied to read/write output folder.')
      
      let file: File | null = null;
      let csvFileHandle: FileSystemFileHandle | null = null;
      try {
        const resultsDir = await outputHandle.getDirectoryHandle('Results')
        // @ts-expect-error values() async iterator
        for await (const entry of resultsDir.values()) {
          if (entry.kind === 'file' && entry.name.endsWith('.csv') && entry.name.startsWith('Results')) {
            csvFileHandle = entry as FileSystemFileHandle
            file = await csvFileHandle.getFile()
            break
          }
        }
      } catch (e) {
        console.warn("Could not find Results directory or CSV", e)
      }

      if (!file) throw new Error('No Results CSV file found in output/Results directory.')
      
      Papa.parse<Record<string, string | number>>(file, {
        header: true,
        skipEmptyLines: true,
        complete: async (results) => {
          let rows = results.data
          const safeTestName = test.name.replace(/[^a-zA-Z0-9_-]/g, '_')

          // Deduplicate rows AND filter for current test only
          const rowMap = new Map<string, Record<string, string | number>>()
          for (const row of rows) {
            const fileId = String(row.file_id || row.image_name || '')
            if (fileId && fileId.includes(`${safeTestName}_page_`)) {
              rowMap.set(fileId, row)
            }
          }
          rows = Array.from(rowMap.values())

          // Separate the answer key row (page_1) from student rows
          const isPage1 = (row: Record<string, string | number>) => 
            Object.values(row).some(val => typeof val === 'string' && val.includes(`${safeTestName}_page_1.png`))
          
          const keyRows = rows.filter(isPage1)
          const studentRows = rows.filter(row => !isPage1(row))
          
          // Sort student rows by score descending
          studentRows.sort((a, b) => {
            const scoreA = parseFloat(String(a.score)) || 0
            const scoreB = parseFloat(String(b.score)) || 0
            return scoreB - scoreA
          })
          
          // Assign ranks
          let currentRank = 1
          let previousScore: number | null = null
          let rankCounter = 1

          const rankedStudentRows = studentRows.map((row) => {
            const currentScore = parseFloat(String(row.score)) || 0
            if (previousScore !== currentScore) {
              currentRank = rankCounter
            }
            previousScore = currentScore
            rankCounter++
            
            return { Rank: currentRank, ...row }
          })
          
          const rankedKeyRows = keyRows.map(row => ({ Rank: 'Key', ...row }))
          
          // Combine back, with keys at the top
          rows = [...rankedKeyRows, ...rankedStudentRows]

          // Write the deduplicated rows to [test-name]_result.csv physically
          const csvString = Papa.unparse(rows)
          const resultsDir = await outputHandle.getDirectoryHandle('Results', { create: true })
          const newFileHandle = await resultsDir.getFileHandle(`${safeTestName}_result.csv`, { create: true })
          const writable = await newFileHandle.createWritable()
          await writable.write(csvString)
          await writable.close()

          // Delete the original Results.csv so it doesn't cause duplicates in future runs
          if (csvFileHandle) {
            try {
              const resultsDir = await outputHandle.getDirectoryHandle('Results')
              await resultsDir.removeEntry(csvFileHandle.name)
            } catch (e) {
              console.warn("Could not delete original Results.csv", e)
            }
          }

          setCsvData(rows)
          setHasPushed(false)
          setStep('complete')
          addToast(`CSV loaded automatically: ${rows.length} rows`, 'success')
        },
        error: (err: Error) => {
          addToast('Error parsing CSV: ' + err.message, 'error')
        }
      })
    } catch (err: unknown) {
      console.error(err)
      addToast('Error reading CSV: ' + (err instanceof Error ? err.message : String(err)), 'error')
    }
  }

  const handleDownloadCsv = () => {
    if (csvData.length === 0) return
    const csvString = Papa.unparse(csvData)
    const blob = new Blob([csvString], { type: 'text/csv;charset=utf-8;' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.setAttribute('download', `results_${test?.name || 'test'}.csv`)
    document.body.appendChild(link)
    link.click()
    document.body.removeChild(link)
    URL.revokeObjectURL(url)
  }

  const handlePushToFirestore = async () => {
    if (!user || !id || csvData.length === 0) return
    const cleanRanges = subjectRanges
      .map(r => ({ name: r.name.trim(), from: Number(r.from), to: Number(r.to) }))
      .filter(r => r.name && r.from > 0 && r.to >= r.from)
    if (cleanRanges.length === 0) {
      addToast('Add at least one subject with a valid question range before pushing.', 'error')
      return
    }
    setIsPushing(true)
    try {
      const { studentsProcessed } = await publishTestResults(id, test.name, csvData, cleanRanges)
      setHasPushed(true)
      addToast(`Pushed test + ${studentsProcessed} student result(s) to Firestore!`, 'success')
    } catch (err: unknown) {
      console.error(err)
      addToast('Error pushing to Firestore: ' + (err instanceof Error ? err.message : String(err)), 'error')
    } finally {
      setIsPushing(false)
    }
  }

  const columns = useMemo(() => {
    if (!csvData || csvData.length === 0) return []
    const keys = Object.keys(csvData[0])
    const priority = ['Rank', 'file_id', 'image_name', 'score', 'Roll_no']
    return keys.sort((a, b) => {
      const idxA = priority.indexOf(a)
      const idxB = priority.indexOf(b)
      if (idxA !== -1 && idxB !== -1) return idxA - idxB
      if (idxA !== -1) return -1
      if (idxB !== -1) return 1
      const qA = a.match(/^q(\d+)$/i)
      const qB = b.match(/^q(\d+)$/i)
      if (qA && qB) return parseInt(qA[1], 10) - parseInt(qB[1], 10)
      return a.localeCompare(b)
    })
  }, [csvData])

  const maxQuestion = useMemo(() => {
    let max = 0
    for (const col of columns) {
      const m = col.match(/^q(\d+)$/i)
      if (m) max = Math.max(max, parseInt(m[1], 10))
    }
    return max
  }, [columns])

  const addSubjectRange = () => {
    setSubjectRanges(prev => [...prev, { name: '', from: 1, to: 1 }])
  }

  const removeSubjectRange = (index: number) => {
    setSubjectRanges(prev => prev.filter((_, i) => i !== index))
  }

  const updateSubjectRange = (index: number, patch: Partial<SubjectRange>) => {
    setSubjectRanges(prev => prev.map((r, i) => (i === index ? { ...r, ...patch } : r)))
  }

  if (loading || !test)
    return <div className="flex items-center justify-center py-20 text-gray-500">Loading...</div>

  return (
    <div className="max-w-4xl mx-auto p-6">
      <div className="mb-6 flex justify-between items-center">
        <div>
          <h1 className="text-2xl font-bold text-gray-800">{test.name}</h1>
          <p className="text-sm text-gray-500">
            Date: {test.date} • Template: {test.templateFolder}
          </p>
        </div>
        <Link to="/" className="text-blue-600 hover:text-blue-800 text-sm font-medium">
          &larr; Back to Dashboard
        </Link>
      </div>

      <div className="bg-white rounded-xl shadow-sm border border-gray-100 p-6 mb-6">
        <input
          type="file"
          accept="application/pdf"
          className="hidden"
          ref={fileInputRef}
          onChange={handleFileSelect}
        />
        {/* Step 1: Upload PDF */}
        {step === 'upload' && (
          <div className="text-center py-12">
            <h3 className="text-lg font-medium text-gray-800 mb-4">Upload PDF to begin</h3>
            <button
              onClick={handlePreFileSelect}
              className="px-6 py-3 bg-blue-600 text-white rounded-lg font-medium hover:bg-blue-700"
            >
              Select PDF File
            </button>
          </div>
        )}

        {/* Step 2: Converting */}
        {step === 'converting' && (
          <div className="text-center py-12">
            <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-blue-600 mx-auto mb-4"></div>
            <h3 className="text-lg font-medium text-gray-800">Converting PDF...</h3>
            <p className="text-sm text-gray-500">
              Reading {pagesCount > 0 ? pagesCount : '...'} pages
            </p>
          </div>
        )}

        {/* Removed redundant step 'ready' as automation replaces ZIP download */}

        {/* Step 3 (was 4): Running — show command + read CSV */}
        {step === 'running' && (
          <div className="space-y-6">
            <div className="flex justify-center items-center gap-4 text-green-600 font-medium">
              <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M5 13l4 4L19 7" />
              </svg>
              Ready! Template files copied & {pagesCount} pages saved to Input folder.
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-700 mb-2">
                Run this command in your terminal:
              </label>
              <div className="flex gap-2">
                <code className="flex-1 bg-gray-900 text-green-400 px-4 py-3 rounded-lg text-sm font-mono break-all">
                  {pythonCmd}
                </code>
                <button
                  onClick={handleCopyCommand}
                  className="px-4 py-2 bg-gray-200 text-gray-800 rounded-lg text-sm font-medium hover:bg-gray-300 whitespace-nowrap"
                >
                  {copied ? '✓ Copied' : 'Copy'}
                </button>
              </div>
            </div>

            <div className="text-center pt-4 border-t border-gray-100">
              <p className="text-sm text-gray-600 mb-3">
                Need an Answer Key? Generate it from Page 1's raw results:
              </p>
              <button
                onClick={handleGenerateAnswerKey}
                className="px-6 py-2 bg-amber-500 text-white rounded-lg font-medium hover:bg-amber-600"
              >
                1. Generate Answer Key (Requires running python first)
              </button>
              <p className="text-xs text-amber-600 mt-2">
                Run the Python command, click this button to fix the answer key, then run Python again.
              </p>
            </div>

            <div className="text-center pt-4 border-t border-gray-100 mt-4">
              <p className="text-sm text-gray-600 mb-3">
                After final grading, read the output CSV:
              </p>
              <button
                onClick={handleReadCsv}
                className="px-6 py-3 bg-emerald-600 text-white rounded-lg font-medium hover:bg-emerald-700"
              >
                2. Read Final Results from Output Folder
              </button>
            </div>
          </div>
        )}

        {/* Step 4: Complete — show CSV table */}
        {step === 'complete' && (
          <div>
            {!hasPushed && (
              <div className="mb-6 bg-gray-50 border border-gray-200 rounded-lg p-4">
                <h4 className="text-sm font-semibold text-gray-800 mb-1">Subjects & question ranges</h4>
                <p className="text-xs text-gray-500 mb-3">
                  {maxQuestion > 0
                    ? `This test has ${maxQuestion} questions (q1–q${maxQuestion}). Assign each question range to a subject before pushing.`
                    : 'Define the subject name and question range for each section of this test.'}
                </p>
                <div className="space-y-2">
                  {subjectRanges.map((r, i) => (
                    <div key={i} className="flex items-center gap-2">
                      <input
                        type="text"
                        placeholder="Subject (e.g. Mathematics)"
                        value={r.name}
                        onChange={e => updateSubjectRange(i, { name: e.target.value })}
                        className="flex-1 px-3 py-1.5 border border-gray-300 rounded-md text-sm"
                      />
                      <span className="text-xs text-gray-500">Q</span>
                      <input
                        type="number"
                        min={1}
                        value={r.from}
                        onChange={e => updateSubjectRange(i, { from: parseInt(e.target.value, 10) || 1 })}
                        className="w-20 px-2 py-1.5 border border-gray-300 rounded-md text-sm"
                      />
                      <span className="text-xs text-gray-500">to</span>
                      <input
                        type="number"
                        min={1}
                        value={r.to}
                        onChange={e => updateSubjectRange(i, { to: parseInt(e.target.value, 10) || 1 })}
                        className="w-20 px-2 py-1.5 border border-gray-300 rounded-md text-sm"
                      />
                      <button
                        onClick={() => removeSubjectRange(i)}
                        className="text-red-500 hover:text-red-700 text-sm px-2"
                        title="Remove"
                      >
                        ✕
                      </button>
                    </div>
                  ))}
                </div>
                <button
                  onClick={addSubjectRange}
                  className="mt-3 text-sm text-blue-600 hover:text-blue-800 font-medium"
                >
                  + Add subject
                </button>
              </div>
            )}

            <div className="flex justify-between items-center mb-4">
              <h3 className="text-lg font-medium text-gray-800">Results ({csvData.length} rows)</h3>
              <div className="flex items-center gap-4">
                <button
                  onClick={handleDownloadCsv}
                  className="px-4 py-2 bg-indigo-600 text-white rounded-lg text-sm font-medium hover:bg-indigo-700"
                >
                  Download CSV
                </button>
                {!hasPushed ? (
                  <button
                    onClick={handlePushToFirestore}
                    disabled={isPushing}
                    className={`px-4 py-2 text-white rounded-lg text-sm font-medium ${isPushing ? 'bg-gray-400' : 'bg-green-600 hover:bg-green-700'}`}
                  >
                    {isPushing ? 'Pushing...' : 'Push to Firestore'}
                  </button>
                ) : (
                  <div className="bg-green-50 px-3 py-1 rounded-full text-green-700 text-sm font-medium">
                    Saved to Firestore
                  </div>
                )}
              </div>
            </div>

            <div className="overflow-x-auto border border-gray-200 rounded-lg max-h-96">
              <table className="w-full text-sm text-left">
                <thead className="bg-gray-50 sticky top-0">
                  <tr>
                    {columns.map((k) => (
                      <th key={k} className="px-4 py-2 font-medium text-gray-600">
                        {k}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {csvData.map((row, i) => (
                    <tr key={i} className="hover:bg-gray-50">
                      {columns.map((k, j) => (
                        <td key={j} className="px-4 py-2">
                          {row[k]}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
