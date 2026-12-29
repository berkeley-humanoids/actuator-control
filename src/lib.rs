mod bus;
mod damiao;
mod erob;
mod robstride;
mod sito;

use pyo3::prelude::*;

#[pymodule]
fn _rust(module: &Bound<'_, PyModule>) -> PyResult<()> {
    module.add_class::<bus::Actuator>()?;
    module.add_class::<bus::ActuatorState>()?;
    module.add_class::<bus::Bus>()?;
    module.add_class::<damiao::DamiaoBus>()?;
    module.add_class::<erob::ERobBus>()?;
    module.add_class::<robstride::RobstrideBus>()?;
    module.add_class::<sito::SitoBus>()?;
    Ok(())
}
