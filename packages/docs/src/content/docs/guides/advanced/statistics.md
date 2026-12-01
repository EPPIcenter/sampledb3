---
title: Statistics
description: Filterable counts and charts for specimens, containers, and storage
---

Open **Statistics** in the sidebar. By default, container counts and charts include **On-site** containers only (excluding containers stored under an [External Location](/docs/guides/workflows/locations/#external--off-site-locations) and archived containers). Use the combinable **Custody** toggle in the header (**On-site**, **Off-site**, **Archived**; at least one stays selected) to include or isolate custody statuses. Filters in the collapsible **Filters** panel apply to the whole page: study, source type, specimen type, container type, tags, collection or creation date range, and location. Active filters—including **Custody** whenever it differs from the **On-site** default—appear as removable chips. If filters match nothing, one empty-state message with **Clear filters** replaces the charts.

Filtering by **Custody** narrows containers only: specimens that have no containers are kept in specimen totals rather than dropped. Because archived containers have no storage location, **Storage Utilization** charts count only containers in storage (on-site and, when selected, off-site).

This page has no export button. For a file of matching containers, use [Multi-study export](/docs/guides/bulk-operations/export/).

Study and subject totals are not here. They are on the [Dashboard](/docs/guides/getting-started/dashboard/) and on the admin **System Statistics** page.

## Layout

1. **Header and Custody toggle** (**On-site**, **Off-site**, **Archived**).
2. **Filters** (collapsible), then active filter chips.
3. Four summary cards, in order: total specimens, total containers, storage locations, container types in use.
4. **Timeline chart display.** Bin size (daily, weekly, monthly, quarterly, yearly), minimum date, and presets: Last 30 days, Last 6 months, This year, All time. These options apply only to Collection Timeline and Creation Timeline in the sections below.
5. Three sections: **Specimen Overview**, **Container Overview**, and **Storage Utilization**. Each has a summary line and pie or bar charts.

## Charts

**Storage Utilization.** **Top Storage Locations** (most containers) and **Containers by Root Location**. Collection-type counts (how many plates, boxes, bags) are on admin **System Statistics**, not here.

**Specimen Overview.** Distribution by specimen type, and **Specimens by Study**.

**Container Overview.** Counts by container type: micronix, cryovial, paper, static well.
