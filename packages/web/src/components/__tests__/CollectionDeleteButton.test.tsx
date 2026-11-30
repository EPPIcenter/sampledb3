import { describe, it, expect, vi, beforeEach } from 'vitest'
import userEvent from '@testing-library/user-event'
import { render, screen } from '../../__tests__/helpers/render'
import CollectionDeleteButton from '../CollectionDeleteButton'

const userState = vi.hoisted(() => ({ isAdmin: false, canWrite: false }))

vi.mock('../../contexts/UserContext', async () => {
  const actual = await vi.importActual<typeof import('../../contexts/UserContext')>('../../contexts/UserContext')
  return {
    ...actual,
    useUser: () => ({ isAdmin: userState.isAdmin, canWrite: userState.canWrite }),
  }
})

describe('CollectionDeleteButton', () => {
  beforeEach(() => {
    userState.isAdmin = false
    userState.canWrite = false
  })

  it('shows the delete trigger to an admin for non-empty and empty collections', async () => {
    userState.isAdmin = true
    userState.canWrite = true
    const onClick = vi.fn()
    await render(<CollectionDeleteButton isEmpty={false} onClick={onClick} />)
    await userEvent.click(screen.getByRole('button', { name: /Delete collection/i }))
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('shows the delete trigger to a member when the collection is empty', async () => {
    userState.isAdmin = false
    userState.canWrite = true
    const onClick = vi.fn()
    await render(<CollectionDeleteButton isEmpty onClick={onClick} />)
    await userEvent.click(screen.getByRole('button', { name: /Delete collection/i }))
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('hides the delete trigger from a member when the collection is not empty', async () => {
    userState.isAdmin = false
    userState.canWrite = true
    await render(<CollectionDeleteButton isEmpty={false} onClick={vi.fn()} />)
    expect(screen.queryByRole('button', { name: /Delete collection/i })).not.toBeInTheDocument()
  })

  it('hides the delete trigger from a viewer even when the collection is empty', async () => {
    userState.isAdmin = false
    userState.canWrite = false
    await render(<CollectionDeleteButton isEmpty onClick={vi.fn()} />)
    expect(screen.queryByRole('button', { name: /Delete collection/i })).not.toBeInTheDocument()
  })
})
