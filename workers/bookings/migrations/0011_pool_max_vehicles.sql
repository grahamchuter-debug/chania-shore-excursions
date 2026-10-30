-- Vehicles the supplier provides in total for a pool. A supplier-confirmed flexible vehicle (one van
-- that can be a 6-seat minivan or a 10-seat Sprinter as bookings require) is counted once in each size
-- column and once here, so two departures can never both claim it. NULL = no extra cap.
ALTER TABLE resource_pools ADD COLUMN max_vehicles INTEGER CHECK (max_vehicles IS NULL OR max_vehicles >= 0);
