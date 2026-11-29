import { Hono } from 'hono'
import type { Database } from '../db/client'
import { reagent } from '../db/schema'
import { eq, and, lte } from 'drizzle-orm'
import { z } from 'zod'
import { sql } from 'drizzle-orm'
import { createAuthMiddleware, createMemberMiddleware } from '../middleware/auth'
import { shiftCalendarDate, utcNow } from '../lib/datetime'
import { requireParam } from '../lib/common-validators'
import { handleRouteError } from '../lib/error-handler'
import { insertedRow } from '../lib/inserted-row'
import { stripRawAuditColumns } from '../lib/user-attribution'
import { withWriteTransaction } from '../db/write-transaction'
import {
  buildFieldChanges,
  exemptCurrentRequestFromActivityGuard,
  recordActivity,
} from '../lib/activity'

/**
 * Create reagents routes with database injection
 * @param database - Database instance (required)
 */
export function createReagentsRoutes(database: Database): Hono {
  const reagents = new Hono()
  const authMiddleware = createAuthMiddleware(database)
  const memberMiddleware = createMemberMiddleware(database)

  // List all reagents
  reagents.get('/', authMiddleware, async (c) => {
    const type = c.req.query('type')
    const expiringWithinDays = c.req.query('expiring_within_days')
    
    let query = database.select().from(reagent)
  
  const conditions = []
  
  if (type) {
    conditions.push(eq(reagent.reagentType, type))
  }
  
  if (expiringWithinDays) {
    const days = parseInt(expiringWithinDays)
    if (!isNaN(days)) {
      // expiration_date is a calendar date; count days from today's UTC date.
      const dateStr = shiftCalendarDate(utcNow(), days)
      conditions.push(
        sql`${reagent.expirationDate} IS NOT NULL AND ${reagent.expirationDate} <= ${dateStr}`
      )
    }
  }
  
  if (conditions.length > 0) {
    query = query.where(and(...conditions) as any) as any
  }
  
  const reagents = await query
  
  return c.json({ reagents: reagents.map(stripRawAuditColumns) })
})

// Get reagent by ID
reagents.get('/:id', authMiddleware, async (c) => {
  const id = parseInt(requireParam(c, 'id'))
  
  if (isNaN(id)) {
    return c.json({ error: 'Invalid reagent ID' }, 400)
  }

    const reagentRecord = await database
      .select()
      .from(reagent)
      .where(eq(reagent.id, id))
      .get()

  if (!reagentRecord) {
    return c.json({ error: 'Reagent not found' }, 404)
  }

  return c.json({ reagent: stripRawAuditColumns(reagentRecord) })
})

// Create reagent
reagents.post('/', memberMiddleware, async (c) => {
  try {
    const body = await c.req.json()
    const schema = z.object({
      name: z.string().min(1),
      reagentType: z.enum(['antibody', 'primer', 'probe', 'enzyme', 'buffer']),
      vendor: z.string().optional(),
      catalogNumber: z.string().optional(),
      lotNumber: z.string().optional(),
      receivedDate: z.string().optional(),
      expirationDate: z.string().optional(),
      storageTemp: z.string().optional(),
      properties: z.record(z.string(), z.unknown()).optional(),
    })
    
    const data = schema.parse(body)
    const user = c.get('user')
    
    const newReagent = await withWriteTransaction(database, async (tx) => {
      const created = insertedRow(
        await tx
          .insert(reagent)
          .values({
            ...data,
            createdBy: user?.id,
            updatedBy: user?.id,
          })
          .returning(),
        'reagent',
      )

      await recordActivity(tx, {
        action: 'reagent.created',
        targetType: 'reagent',
        targetId: created.id,
        targetLabel: created.name,
        summary: {
          reagentType: created.reagentType,
          vendor: created.vendor ?? null,
        },
        targets: [{ entityType: 'reagent', entityId: created.id, relation: 'created' }],
      })

      return created
    })
    return c.json({ reagent: stripRawAuditColumns(newReagent) }, 201)
  } catch (error) {
    return handleRouteError(error, c)
  }
})

// Update reagent
reagents.patch('/:id', memberMiddleware, async (c) => {
  try {
    const id = parseInt(requireParam(c, 'id'))
    if (isNaN(id)) {
      return c.json({ error: 'Invalid reagent ID' }, 400)
    }

    const body = await c.req.json()
    const schema = z.object({
      name: z.string().min(1).optional(),
      reagentType: z.enum(['antibody', 'primer', 'probe', 'enzyme', 'buffer']).optional(),
      vendor: z.string().optional(),
      catalogNumber: z.string().optional(),
      lotNumber: z.string().optional(),
      receivedDate: z.string().optional(),
      expirationDate: z.string().optional(),
      storageTemp: z.string().optional(),
      properties: z.record(z.string(), z.unknown()).optional(),
    })
    
    const data = schema.parse(body)
    const user = c.get('user')
    
    const updated = await withWriteTransaction(database, async (tx) => {
      const existing = await tx
        .select()
        .from(reagent)
        .where(eq(reagent.id, id))
        .get()

      if (!existing) {
        return null
      }

      const [row] = await tx
        .update(reagent)
        .set({
          ...data,
          lastUpdated: utcNow(),
          updatedBy: user?.id,
        })
        .where(eq(reagent.id, id))
        .returning()

      const changes = buildFieldChanges(
        existing as Record<string, unknown>,
        row as Record<string, unknown>,
        [
          'name',
          'reagentType',
          'vendor',
          'catalogNumber',
          'lotNumber',
          'receivedDate',
          'expirationDate',
          'storageTemp',
          'properties',
        ],
      )
      if (Object.keys(changes).length > 0) {
        await recordActivity(tx, {
          action: 'reagent.updated',
          targetType: 'reagent',
          targetId: id,
          targetLabel: row.name,
          summary: { changes },
          targets: [{ entityType: 'reagent', entityId: id, relation: 'updated' }],
        })
      } else {
        exemptCurrentRequestFromActivityGuard('No reagent fields changed')
      }

      return row
    })

    if (!updated) {
      return c.json({ error: 'Reagent not found' }, 404)
    }
    return c.json({ reagent: stripRawAuditColumns(updated) })
  } catch (error) {
    return handleRouteError(error, c)
  }
  })

  return reagents
}
