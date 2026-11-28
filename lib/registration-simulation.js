import logger from './logger.js';

// The simulator is disabled by default in production now that real registration is wired up.
// It remains available for standalone testing and in unit tests.
const SIM_ENABLED = process.env.REG_SIM_ENABLED === 'true' || process.env.NODE_ENV === 'test';

/**
 * Simulates phone registration lifecycle for testing purposes
 * This is a temporary simulation until a proper worker process is implemented
 */
class RegistrationSimulator {
  constructor() {
    this.activeSimulations = new Map();
  }

  /**
   * Start simulation for a phone registration
   * @param {string} registrationId - The ID of the registration to simulate
   */
  async startSimulation(registrationId) {
    if (!SIM_ENABLED) return;
    // Clear any existing simulation for this registration
    this.stopSimulation(registrationId);

    const simulation = {
      registrationId,
      timeouts: [],
      startTime: Date.now()
    };

    this.activeSimulations.set(registrationId, simulation);

    try {
      // Step 1: Set status to active and state to initial
      await this.updateRegistration(registrationId, {
        status: 'active',
        state: 'initial'
      });
      // Stopped, or started again, while the write was in flight: start no timers.
      if (!this.isCurrent(simulation)) return;

      // Step 2: After 3-60 seconds, state goes to registering
      const registeringDelay = this.getRandomDelay(3000, 60000);
      const registeringTimeout = setTimeout(async () => {
        await this.updateRegistration(registrationId, { state: 'registering' });
      }, registeringDelay);
      simulation.timeouts.push(registeringTimeout);

      // Step 3: After another 3-10 seconds, 75% registered, 25% failed
      const finalDelay = this.getRandomDelay(3000, 10000);
      const finalTimeout = setTimeout(async () => {
        const isSuccess = Math.random() < 0.75; // 75% success rate
        await this.updateRegistration(registrationId, { 
          state: isSuccess ? 'registered' : 'failed' 
        });
        // A stop during the write cleared the timers it knew of. Timers started
        // after it would never be cleared, and fire minutes later.
        if (!this.isCurrent(simulation)) return;

        // Step 4: After 120-240 seconds, 50% chance to flip state
        const flipDelay = this.getRandomDelay(120000, 240000);
        const flipTimeout = setTimeout(async () => {
          if (Math.random() < 0.5) { // 50% chance to flip
            const { PhoneRegistration } = await import('./database.js');
            const currentRecord = await PhoneRegistration.findByPk(registrationId);
            if (currentRecord) {
              const newState = currentRecord.state === 'registered' ? 'failed' : 'registered';
              await this.updateRegistration(registrationId, { state: newState });
            }
          }
        }, flipDelay);
        simulation.timeouts.push(flipTimeout);

        // Step 5: After 300 seconds total, if state is failed, set status to failed
        const statusCheckDelay = 300000 - finalDelay; // 300s total minus time already waited
        if (statusCheckDelay > 0) {
          const statusTimeout = setTimeout(async () => {
            const { PhoneRegistration } = await import('./database.js');
            const currentRecord = await PhoneRegistration.findByPk(registrationId);
            if (currentRecord && currentRecord.state === 'failed') {
              await this.updateRegistration(registrationId, { status: 'failed' });
            }
          }, statusCheckDelay);
          simulation.timeouts.push(statusTimeout);
        }
      }, finalDelay);
      simulation.timeouts.push(finalTimeout);

    } catch (error) {
      logger.error({ err: error, registrationId }, 'Error in registration simulation');
      this.stopSimulation(registrationId);
    }
  }

  /**
   * True while this simulation is the one registered for its registration
   * @param {object} simulation - A simulation made by startSimulation
   * @returns {boolean}
   */
  isCurrent(simulation) {
    return this.activeSimulations.get(simulation.registrationId) === simulation;
  }

  /**
   * Stop simulation for a registration
   * @param {string} registrationId - The ID of the registration
   */
  stopSimulation(registrationId) {
    if (!SIM_ENABLED) return;
    const simulation = this.activeSimulations.get(registrationId);
    if (simulation) {
      // Clear all timeouts
      simulation.timeouts.forEach(timeout => clearTimeout(timeout));
      this.activeSimulations.delete(registrationId);
    }
  }

  /**
   * Update registration in database
   * @param {string} registrationId - The ID of the registration
   * @param {object} updates - Fields to update
   */
  async updateRegistration(registrationId, updates) {
    if (!SIM_ENABLED) return;
    try {
      const { PhoneRegistration } = await import('./database.js');
      const registration = await PhoneRegistration.findByPk(registrationId);
      if (registration) {
        await registration.update(updates);
      }
    } catch (error) {
      logger.error({ err: error, registrationId }, 'Error updating registration');
    }
  }

  /**
   * Get random delay between min and max milliseconds
   * @param {number} min - Minimum delay in milliseconds
   * @param {number} max - Maximum delay in milliseconds
   * @returns {number} Random delay
   */
  getRandomDelay(min, max) {
    return Math.floor(Math.random() * (max - min + 1)) + min;
  }

  /**
   * Get simulation status for a registration
   * @param {string} registrationId - The ID of the registration
   * @returns {object|null} Simulation status or null if not found
   */
  getSimulationStatus(registrationId) {
    if (!SIM_ENABLED) return null;
    const simulation = this.activeSimulations.get(registrationId);
    if (!simulation) return null;

    return {
      registrationId,
      startTime: simulation.startTime,
      duration: Date.now() - simulation.startTime,
      activeTimeouts: simulation.timeouts.length
    };
  }

  /**
   * Get all active simulations
   * @returns {Array} Array of simulation statuses
   */
  getAllSimulations() {
    if (!SIM_ENABLED) return [];
    return Array.from(this.activeSimulations.values()).map(sim => ({
      registrationId: sim.registrationId,
      startTime: sim.startTime,
      duration: Date.now() - sim.startTime,
      activeTimeouts: sim.timeouts.length
    }));
  }
}

// Export singleton instance
export const registrationSimulator = new RegistrationSimulator();
