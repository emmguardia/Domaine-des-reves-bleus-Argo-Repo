import { Link } from 'react-router-dom';

const NotFound = () => (
  <div className="pt-32 pb-16 container mx-auto px-6 text-center">
    <h1 className="text-4xl font-bold text-gray-800 mb-4">Page introuvable</h1>
    <p className="text-gray-600 mb-8">Cette page n'existe pas ou a été déplacée.</p>
    <Link to="/" className="button-primary inline-block">Retour à l'accueil</Link>
  </div>
);

export default NotFound;
