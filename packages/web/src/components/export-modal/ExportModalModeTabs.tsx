import { Tabs } from '@eppicenter/ui/react'

type UploadMode = 'manual' | 'csv'

interface ExportModalModeTabsProps {
  uploadMode: UploadMode
  onSwitchMode: (mode: UploadMode) => void
}

export default function ExportModalModeTabs({ uploadMode, onSwitchMode }: ExportModalModeTabsProps) {
  return (
    <Tabs
      className="mb-6"
      label="Choose subjects"
      value={uploadMode}
      onChange={onSwitchMode}
      tabs={[
        { value: 'manual', label: 'Manual Selection' },
        { value: 'csv', label: 'CSV Upload' },
      ]}
    />
  )
}
